/**
 * @jest-environment jsdom
 */
// "For you" (#579, Can 21 Dec): after each learning session a fast model puts
// the session's findings in each reader's order from their profile. The lists
// show that first in each reading group, then the rest by priority, and give
// the project's own order back in one click. Nothing is hidden.
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import FindingsList from '@/components/business/findings/FindingsList';
import { EMPTY_SET, followedBy } from '@/lib/business/finding-set';
import type { BusinessFinding, Severity } from '@/lib/business/finding';
import { forYou, readingGroups } from '@/lib/business/finding';

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/b/insights',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock('@/lib/readState', () => ({ useReadSet: () => new Set<string>(), markRead: jest.fn() }));
jest.mock('@/lib/business/last-read', () => ({ readLastOpened: () => null, rememberLastOpened: jest.fn() }));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({ useFeatureEnabled: () => ({ enabled: true, loading: false }) }));
let mockOrder = { insight_ids: ['g2', 'p2'], recommendation_ids: [] as string[] };
jest.mock('@/lib/bots-api', () => ({
  botsApi: { order: jest.fn(() => Promise.resolve(mockOrder)), team: jest.fn(() => Promise.resolve({ team: [] })) },
}));

function insight(id: string, severity: Severity, area: string): BusinessFinding {
  return { id, kind: 'insight', headline: `Insight ${id}`, description: '', severity, analysisArea: area, actions: [], relatedInsightIds: [] };
}
const FINDINGS = [insight('g1', 'high', 'geo'), insight('g2', 'low', 'geo'), insight('p1', 'high', 'pricing'), insight('p2', 'medium', 'pricing')];

let mockBusiness: unknown;
jest.mock('@/components/business/BusinessProvider', () => ({ useBusiness: () => mockBusiness }));

function headlines(): string[] {
  return screen.getAllByText(/^Insight /).map((e) => e.textContent ?? '');
}

beforeEach(() => {
  mockOrder = { insight_ids: ['g2', 'p2'], recommendation_ids: [] };
  mockBusiness = {
    projectId: '6a8f4e5c3ac07d0f268a2bc1',
    insights: followedBy(EMPTY_SET, FINDINGS, { complete: true, consumed: FINDINGS.length, unreadable: 0 }),
    recommendations: EMPTY_SET,
    errorFor: () => null,
    loadingFor: () => false,
    reloadFindings: jest.fn(),
    loadMore: jest.fn(),
  };
});

describe('the Insights list, for you', () => {
  it('shows the reader’s order first, the rest by priority, and the project’s order on request', async () => {
    render(<MantineProvider><FindingsList kind="insight" /></MantineProvider>);
    await waitFor(() => expect(headlines().slice(0, 2)).toEqual(['Insight g2', 'Insight p2']));
    expect(headlines()).toHaveLength(4);
    await userEvent.click(screen.getByTestId('b-sort-priority'));
    expect(headlines()[headlines().length - 1]).toBe('Insight g2');
    await userEvent.click(screen.getByTestId('b-sort-foryou'));
    expect(headlines()[0]).toBe('Insight g2');
  });

  it('keeps the project’s order before there is a for-you order', async () => {
    mockOrder = { insight_ids: [], recommendation_ids: [] };
    render(<MantineProvider><FindingsList kind="insight" /></MantineProvider>);
    await waitFor(() => expect(headlines()).toHaveLength(4));
    expect(headlines()[headlines().length - 1]).toBe('Insight g2');
    expect(screen.queryByTestId('b-sort-priority')).not.toBeInTheDocument();
  });
});

describe('forYou', () => {
  it('puts the ordered ones first, then own topics, then the rest, and drops nothing', () => {
    const ids = forYou(FINDINGS, ['p2'], new Set(['geo'])).map((f) => f.id);
    expect(ids).toEqual(['p2', 'g1', 'g2', 'p1']);
    expect(forYou(FINDINGS, [], new Set()).map((f) => f.id)).toEqual(['g1', 'p1', 'p2', 'g2']);
  });
});

describe('the reading order', () => {
  // Can, 21 Dec: "people will read it, not machines". Strongest evidence first
  // among the urgent, a rejected claim last whatever its priority, and the
  // reader's own picks first inside each group.
  const graded = (id: string, tier: string, verdict: string | null, score: number): BusinessFinding => ({
    ...insight(id, 'high', 'geo'),
    scoring: { priority_tier: tier, priority_score: score } as BusinessFinding['scoring'],
    validation: verdict ? { combined: verdict } : undefined,
  } as BusinessFinding);
  const LIST = [
    graded('partial', 'critical', 'partial', 3),
    graded('rejected', 'critical', 'rejected', 9),
    graded('supported-low', 'critical', 'supported', 1),
    graded('supported-high', 'critical', 'supported', 2),
    graded('high', 'high', 'partial', 5),
  ];

  it('groups by priority, then by evidence, with a rejected claim last', () => {
    const groups = readingGroups(LIST);
    expect(groups.map((g) => g.label)).toEqual([
      'Act now · Supported',
      'Act now · Partial evidence',
      'High · Partial evidence',
      'Act now · Rejected',
    ]);
    // Inside a group, the higher priority score first.
    expect(groups[0].findings.map((f) => f.id)).toEqual(['supported-high', 'supported-low']);
  });

  it('puts the reader’s picks first inside their group, and shows each finding once', () => {
    const groups = readingGroups(LIST, ['supported-low', 'rejected']);
    expect(groups[0].findings.map((f) => f.id)).toEqual(['supported-low', 'supported-high']);
    // A pick does not lift a rejected claim out of its place at the end.
    expect(groups[groups.length - 1].findings.map((f) => f.id)).toEqual(['rejected']);
    expect(groups.flatMap((g) => g.findings)).toHaveLength(LIST.length);
  });
});
