/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import WebToolsPage, { outcome } from '@/app/projects/[id]/settings/web-tools/page';
import type { WebActivity, WebToolsView } from '@/lib/web-tools-api';

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1' }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true, default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

let mockFeat = { enabled: true, loading: false };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({ useFeatureEnabled: () => mockFeat }));
let mockAdmin = true;
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: () => mockAdmin, resolved: true }),
}));

const get = jest.fn();
const save = jest.fn();
const activity = jest.fn();
jest.mock('@/lib/web-tools-api', () => {
  const actual = jest.requireActual('@/lib/web-tools-api');
  return {
    ...actual,
    webToolsApi: {
      get: (...a: unknown[]) => get(...a),
      save: (...a: unknown[]) => save(...a),
      activity: (...a: unknown[]) => activity(...a),
    },
  };
});

function view(enabled: boolean): WebToolsView {
  return {
    settings: { enabled, only_sites: [], blocked_sites: ['bad.example'], blocked_terms: [] },
    deployment: { provider: 'parallel', fetch_mode: 'vendor_then_reader', only_sites: [], blocked_sites: [], max_searches_per_turn: 5, max_fetches_per_turn: 5, max_searches_per_run: 10, max_fetches_per_run: 10 },
  };
}

const sent: WebActivity = { id: 'a1', project_id: 'p1', surface: 'ask', kind: 'search', status: 'sent', text: 'eurozone retail sales October 2026', results: [{ url: 'https://x.example' }], latency_ms: 900, created_at: '2026-12-11T09:00:00Z' };
const refused: WebActivity = { id: 'a2', project_id: 'p1', surface: 'discovery', kind: 'search', status: 'refused', text: 'Avery Quill reviews', rule: 'data_value', detail: 'it repeats a name, id or code from the project\'s data.', latency_ms: 0, created_at: '2026-12-11T08:00:00Z' };

// Mantine puts the test id on the switch's input.
function switchInput(): HTMLInputElement {
  const el = screen.getByTestId('web-tools-enabled');
  return (el.tagName === 'INPUT' ? el : el.querySelector('input')) as HTMLInputElement;
}

function mount() {
  return render(<MantineProvider><WebToolsPage /></MantineProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFeat = { enabled: true, loading: false };
  mockAdmin = true;
  get.mockResolvedValue(view(false));
  activity.mockResolvedValue({ entries: [sent, refused] });
});

describe('web tools settings', () => {
  it('lets an admin switch web tools on and saves the lists whole', async () => {
    save.mockResolvedValue(view(true));
    mount();
    await screen.findByTestId('web-tools-enabled');
    expect(switchInput()).not.toBeChecked();
    expect(screen.getByTestId('web-tools-save')).toBeDisabled();
    fireEvent.click(switchInput());
    fireEvent.change(screen.getByTestId('web-tools-blocked-terms'), { target: { value: 'Orion\n Lighthouse ,' } });
    fireEvent.click(screen.getByTestId('web-tools-save'));
    await waitFor(() => expect(save).toHaveBeenCalledWith('p1', {
      enabled: true, only_sites: [], blocked_sites: ['bad.example'], blocked_terms: ['Orion', 'Lighthouse'],
    }));
  });

  it('shows the limits the operator set', async () => {
    mount();
    expect(await screen.findByTestId('web-tools-limits')).toHaveTextContent('5 searches and 5 page reads per answer');
  });

  it('is read-only, and hides the log, for anyone but an admin', async () => {
    mockAdmin = false;
    mount();
    await screen.findByTestId('read-only-note');
    expect(switchInput()).toBeDisabled();
    expect(screen.queryByTestId('activity-table')).not.toBeInTheDocument();
    expect(activity).not.toHaveBeenCalled();
  });

  it('says so when the deployment does not offer web tools', async () => {
    mockFeat = { enabled: false, loading: false };
    mount();
    expect(await screen.findByTestId('web-tools-unavailable')).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('web activity', () => {
  it('lists what left, with the exact text and every refusal', async () => {
    mount();
    const rows = await screen.findAllByTestId('activity-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('eurozone retail sales October 2026');
    expect(rows[0]).toHaveTextContent('1 results');
    expect(rows[1]).toHaveTextContent('Discovery');
    expect(rows[1]).toHaveTextContent('refused');
  });

  it('explains each outcome', () => {
    expect(outcome({ ...sent, kind: 'fetch', reader: 'vendor' })).toBe('read by the search provider');
    expect(outcome({ ...sent, kind: 'fetch', reader: 'reader', fallback: true })).toBe('read by DecisionBox (fallback)');
    expect(outcome(refused)).toContain('repeats a name');
  });
});
