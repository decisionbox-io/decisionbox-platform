/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import UsagePage from '@/app/settings/usage/page';
import UsagePersonPage from '@/app/settings/usage/person/page';
import UsageConversationPage from '@/app/settings/usage/conversations/[sessionId]/page';
import { UsageApiError, type UsageOverview } from '@/lib/usage-api';

let mockSearch = new URLSearchParams();
const mockReplace = jest.fn();
jest.mock('next/navigation', () => ({
  useSearchParams: () => mockSearch,
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => '/settings/usage',
  useParams: () => ({ sessionId: 's1' }),
}));
jest.mock('next/dynamic', () => () => () => null);
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/projects/StepsPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/common/Markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => <div>{children}</div>,
}));

// Usage is the usage.view permission.
let mockRole = { isAdmin: true, loading: false };
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: (perm: string) => perm !== 'usage.view' || mockRole.isAdmin, loading: mockRole.loading }),
}));

let mockCaps: Record<string, boolean> = { 'usage-analytics': true };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: (k: string) => ({ enabled: Boolean(mockCaps[k]), loading: false }),
}));

const overview = jest.fn();
const people = jest.fn();
const summaries = jest.fn();
const person = jest.fn();
const conversation = jest.fn();
jest.mock('@/lib/usage-api', () => ({
  ...jest.requireActual('@/lib/usage-api'),
  usageApi: {
    overview: (...a: unknown[]) => overview(...a),
    people: (...a: unknown[]) => people(...a),
    summaries: (...a: unknown[]) => summaries(...a),
    person: (...a: unknown[]) => person(...a),
    conversation: (...a: unknown[]) => conversation(...a),
    projects: () => Promise.resolve([{ id: 'p1', name: 'Sales' }]),
  },
}));

const ZERO = { active_people: 0, questions: 0, charts: 0, reports: 0, summaries_opened: 0, summaries_read: 0, seconds_active: 0 };
const BUSY: UsageOverview = {
  totals: { active_people: 3, questions: 12, charts: 4, reports: 1, summaries_opened: 5, summaries_read: 2, seconds_active: 7500 },
  previous: { ...ZERO, questions: 6 },
  series: [],
  tracking_since: '2020-01-01T00:00:00Z',
};

function renderPage(node: React.ReactNode) {
  return render(<MantineProvider>{node}</MantineProvider>);
}

beforeEach(() => {
  mockSearch = new URLSearchParams();
  mockRole = { isAdmin: true, loading: false };
  mockCaps = { 'usage-analytics': true };
  for (const f of [overview, people, summaries, person, conversation]) f.mockReset();
  overview.mockResolvedValue(BUSY);
  people.mockResolvedValue([]);
  summaries.mockResolvedValue([]);
});

describe('Usage page (#539)', () => {
  it('tells a non-admin they have no access, and loads nothing', () => {
    mockRole = { isAdmin: false, loading: false };
    renderPage(<UsagePage />);
    expect(screen.getByTestId('usage-no-access')).toHaveTextContent("You don't have access to Usage");
    expect(overview).not.toHaveBeenCalled();
  });

  it('says when an operator switched it off', () => {
    mockCaps = {};
    renderPage(<UsagePage />);
    expect(screen.getByTestId('usage-off')).toBeInTheDocument();
    expect(overview).not.toHaveBeenCalled();
  });

  it('shows the headline numbers with the change against the previous period', async () => {
    renderPage(<UsagePage />);
    expect(await screen.findByTestId('tile-questions')).toHaveTextContent('12');
    expect(screen.getByTestId('tile-seconds_active')).toHaveTextContent('2 h 05 min');
    expect(screen.getByText('+100% vs previous')).toBeInTheDocument();
    expect(screen.queryByTestId('usage-tracking-note')).not.toBeInTheDocument();
  });

  it('explains an empty range', async () => {
    overview.mockResolvedValue({ totals: ZERO, previous: ZERO, series: [] });
    renderPage(<UsagePage />);
    expect(await screen.findByTestId('usage-empty')).toHaveTextContent('No activity in this range');
    // Nothing recorded yet: say time starts being recorded from now on.
    expect(screen.getByTestId('usage-tracking-note')).toHaveTextContent('start being recorded');
  });

  it('notes when the range reaches back before time was recorded', async () => {
    overview.mockResolvedValue({ ...BUSY, tracking_since: new Date().toISOString() });
    renderPage(<UsagePage />);
    expect(await screen.findByTestId('usage-tracking-note')).toHaveTextContent('recorded from');
  });

  it('shows an error state', async () => {
    overview.mockRejectedValue(new UsageApiError('range is longer than usage data is kept', 400));
    renderPage(<UsagePage />);
    expect(await screen.findByTestId('usage-error')).toHaveTextContent('range is longer than usage data is kept');
  });

  it('lists people, linking each to their page with the range kept', async () => {
    mockSearch = new URLSearchParams('tab=people&range=30d');
    people.mockResolvedValue([
      { sub: 'u1', email: 'ana@example.com', seconds_active: 600, questions: 3, charts: 1, reports: 0, summaries_opened: 2, summaries_read: 1, known: true },
      { sub: 'u2', email: '', seconds_active: 0, questions: 1, charts: 0, reports: 0, summaries_opened: 0, summaries_read: 0, known: false },
    ]);
    renderPage(<UsagePage />);
    const link = await screen.findByText('ana@example.com');
    expect(link.closest('a')).toHaveAttribute('href', '/settings/usage/person?range=30d&sub=u1');
    expect(screen.getByText('Not signed in since usage tracking began')).toBeInTheDocument();
    expect(screen.getByText(/of 2 opened/)).toBeInTheDocument();
  });

  it('lists executive summaries, including the ones nobody opened', async () => {
    mockSearch = new URLSearchParams('tab=summaries');
    summaries.mockResolvedValue([
      { discovery_id: 'd1', project_id: 'p1', project_name: 'Sales', title: 'December review', version: 2, generated_at: '2026-12-01T07:00:00Z',
        opened: 0, read: 0, average_reading_seconds: 0, readers: [], summary_found: true },
    ]);
    renderPage(<UsagePage />);
    expect(await screen.findByText('December review')).toBeInTheDocument();
    // Opens the version the row describes, not whatever is newest.
    expect(screen.getByRole('link', { name: 'Sales' })).toHaveAttribute('href', '/projects/p1/discoveries/d1/executive-summary?version=2');
    expect(screen.getByText('Not opened yet')).toBeInTheDocument();
  });
});

describe('Usage person page (#539)', () => {
  it('lists their questions, each opening its conversation', async () => {
    mockSearch = new URLSearchParams('sub=u1');
    person.mockResolvedValue({
      person: { sub: 'u1', email: 'ana@example.com', seconds_active: 60, questions: 1, charts: 0, reports: 0, summaries_opened: 0, summaries_read: 0, known: true },
      questions: [{ session_id: 's1', message_index: 2, question: 'Why did March drop?', project_id: 'p1', project_name: 'Sales', asked_at: '2026-12-02T10:00:00Z', charts: 0 }],
      questions_total: 1,
      reports: [],
      summaries: [],
      time_by_area: [{ area: 'ask', seconds: 60 }],
    });
    renderPage(<UsagePersonPage />);
    const q = await screen.findByText('Why did March drop?');
    expect(q.closest('a')).toHaveAttribute('href', '/settings/usage/conversations/s1?sub=u1&m=2');
    expect(screen.getByTestId('usage-person-name')).toHaveTextContent('ana@example.com');
    expect(screen.getByText('No reports in this range.')).toBeInTheDocument();
    expect(screen.getByTestId('usage-person-areas')).toHaveTextContent('Ask');
  });
});

describe('Usage person page paging (#539)', () => {
  const page = (total: number) => ({
    person: { sub: 'u1', email: 'ana@example.com', seconds_active: 0, questions: total, charts: 0, reports: 0, summaries_opened: 0, summaries_read: 0, known: true },
    questions: [{ session_id: 's1', message_index: 0, question: 'Q', project_id: 'p1', project_name: 'Sales', asked_at: '2026-12-02T10:00:00Z', charts: 0 }],
    questions_total: total, reports: [], summaries: [], time_by_area: [],
  });

  it('starts again from the newest question when the range changes', async () => {
    mockSearch = new URLSearchParams('sub=u1');
    person.mockResolvedValue(page(120));
    const { rerender } = renderPage(<UsagePersonPage />);
    (await screen.findByText('Older')).click();
    await waitFor(() => expect(person.mock.calls.at(-1)?.[3]).toBe(50));
    mockSearch = new URLSearchParams('sub=u1&range=30d');
    rerender(<MantineProvider><UsagePersonPage /></MantineProvider>);
    await waitFor(() => expect(person.mock.calls.at(-1)?.[3]).toBe(0));
  });
});

describe('Usage conversation page (#539)', () => {
  it('renders the conversation read-only', async () => {
    conversation.mockResolvedValue({
      conversation: {
        id: 's1', project_id: 'p1', user_id: 'u1', title: 'Revenue', created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:05:00Z',
        messages: [{ question: 'Revenue by region?', answer: 'North leads.', sources: [], model: 'm', created_at: '2026-12-01T09:00:00Z' }],
      },
      person: { sub: 'u1', email: 'ana@example.com', known: true },
      project_name: 'Sales',
    });
    renderPage(<UsageConversationPage />);
    expect(await screen.findByText('Revenue by region?')).toBeInTheDocument();
    expect(screen.getByText('North leads.')).toBeInTheDocument();
    expect(screen.getByText(/ana@example.com · Sales/)).toBeInTheDocument();
    // No input: the admin reads, never asks.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('names a report the person generated without offering a download the admin cannot use', async () => {
    conversation.mockResolvedValue({
      conversation: {
        id: 's1', project_id: 'p1', user_id: 'u1', title: 'Deck', created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:05:00Z',
        messages: [{
          question: 'Make a deck', answer: 'Done.', sources: [], model: 'm', created_at: '2026-12-01T09:00:00Z',
          // As the API serves it: a stored output in BSON's ordered-pair shape.
          tool_events: [{ round: 1, name: 'generate_report', output: [
            { Key: 'report_id', Value: 'r1' }, { Key: 'version', Value: 2 }, { Key: 'format', Value: 'pptx' },
            { Key: 'title', Value: 'Regional review' },
            { Key: 'download_path', Value: '/api/v1/projects/p1/reports/r1/download/2' },
          ] }],
        }],
      },
      person: { sub: 'u1', email: 'ana@example.com', known: true },
      project_name: 'Sales',
    });
    renderPage(<UsageConversationPage />);
    expect(await screen.findByTestId('usage-conversation-reports')).toHaveTextContent('Generated a report: Regional review (PPTX, version 2)');
    expect(screen.queryByRole('link', { name: /download/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /download/i })).not.toBeInTheDocument();
  });

  it('says plainly when the conversation is gone', async () => {
    conversation.mockRejectedValue(new UsageApiError('conversation not found', 404));
    renderPage(<UsageConversationPage />);
    expect(await screen.findByTestId('usage-conversation-gone')).toBeInTheDocument();
  });
});
