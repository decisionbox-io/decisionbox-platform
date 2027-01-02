/**
 * @jest-environment jsdom
 */

/**
 * The business home's rule: every number opens exactly what it counted (#519).
 *
 * This is the assertion the mobile client's own comments ask for. A tile that
 * groups severities cannot lead anywhere true — "10 need attention" over
 * critical + high, opening the list filtered to critical, shows nothing at all
 * when all ten are high — so the tile names ONE severity, the worst that
 * actually has findings, and opens that one.
 */

import '@testing-library/jest-dom';
import { render, screen, within } from '@testing-library/react';
import BusinessHomePage from '@/components/business/home/HomeOverview';
import { worstWithFindings } from '@/lib/business/finding';
import { EMPTY_SET, followedBy } from '@/lib/business/finding-set';
import type { BusinessFinding, Severity } from '@/lib/business/finding';
import type { InsightValidation } from '@/lib/api';

// The full view's way in is shown to admins only (lib/role reads the session).
jest.mock('@/lib/role', () => ({ useRole: () => ({ loading: false, isAdmin: true }) }));

jest.mock('next/navigation', () => ({
  usePathname: () => '/b',
  useParams: () => ({}),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/lib/readState', () => ({
  useReadSet: () => new Set<string>(),
  markRead: jest.fn(),
}));

let mockBusiness: ReturnType<typeof businessValue>;
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => mockBusiness,
}));

function insight(
  id: string,
  severity: Severity,
  extra: Partial<BusinessFinding> = {},
): BusinessFinding {
  return {
    id,
    kind: 'insight',
    headline: `Insight ${id}`,
    description: 'Something happened in the data.',
    severity,
    actions: [],
    relatedInsightIds: [],
    ...extra,
  };
}

function recommendation(id: string, priority?: number): BusinessFinding {
  return {
    id,
    kind: 'recommendation',
    headline: `Do ${id}`,
    description: 'A concrete next step.',
    severity: 'other',
    priority,
    actions: [],
    relatedInsightIds: [],
  };
}

function checked(verdict: 'confirmed' | 'supported' | 'rejected'): InsightValidation {
  return { combined: verdict };
}

function businessValue(
  insights: BusinessFinding[],
  recommendations: BusinessFinding[],
  { complete = true, threads = [] as { id: string }[] } = {},
) {
  const set = (items: BusinessFinding[]) =>
    followedBy(EMPTY_SET, items, { complete, consumed: items.length, unreadable: 0 });
  return {
    projectId: '6a8f4e5c3ac07d0f268a2bc1',
    project: { id: '6a8f4e5c3ac07d0f268a2bc1', name: 'Acme Retail', domain: 'retail', category: 'grocery' },
    projects: [],
    projectsLoading: false,
    projectsError: null,
    selectProject: jest.fn(),
    reloadProjects: jest.fn(),
    insights: set(insights),
    recommendations: set(recommendations),
    findingsLoading: false,
    findingsError: null,
    // Which list failed, so a tile can say it has no number rather than
    // showing a zero the reader cannot see through.
    errorFor: () => null,
    loadMore: jest.fn(),
    reloadFindings: jest.fn(),
    threads,
    threadsError: null,
    reloadThreads: jest.fn(),
    me: null,
    identityResolved: true,
    signedIn: true,
  } as never;
}

function hrefOfTile(key: string): string | null {
  return screen.getByTestId(`b-tile-${key}`).getAttribute('href');
}

describe('worstWithFindings', () => {
  it('is the worst severity that actually has findings', () => {
    expect(worstWithFindings([insight('a', 'high'), insight('b', 'low')])).toBe('high');
    expect(worstWithFindings([insight('a', 'medium'), insight('b', 'low')])).toBe('medium');
    expect(worstWithFindings([insight('a', 'critical'), insight('b', 'high')])).toBe('critical');
  });

  it('is an honest zero on an all-informational project', () => {
    // Nothing in triage at all. Critical is then zero, and it matches the
    // breakdown bar beneath it.
    expect(worstWithFindings([insight('a', 'info')])).toBe('critical');
    expect(worstWithFindings([])).toBe('critical');
  });
});

describe('the home tiles', () => {
  it('opens exactly the severity it counted', () => {
    // Ten high, no critical: the tile must say High and open the high list.
    // A tile that grouped them and opened "critical" would show nothing.
    mockBusiness = businessValue(
      Array.from({ length: 10 }, (_, i) => insight(`h${i}`, 'high')),
      [],
    );
    render(<BusinessHomePage />);
    const tile = screen.getByTestId('b-tile-worst');
    expect(within(tile).getByText('High')).toBeInTheDocument();
    expect(within(tile).getByText('10')).toBeInTheDocument();
    expect(tile).toHaveAttribute('href', '/b/insights?severity=high');
  });

  it('counts and opens the checked insights, not every insight', () => {
    mockBusiness = businessValue(
      [
        insight('a', 'high', { validation: checked('confirmed') }),
        insight('b', 'high', { validation: checked('supported') }),
        insight('c', 'high', { validation: checked('rejected') }),
      ],
      [],
    );
    render(<BusinessHomePage />);
    const tile = screen.getByTestId('b-tile-checked');
    expect(within(tile).getByText('2')).toBeInTheDocument();
    expect(tile).toHaveAttribute('href', '/b/insights?checked=true');
  });

  it('offers conversations instead when nothing was ever checked', () => {
    mockBusiness = businessValue([insight('a', 'high')], [], { threads: [{ id: 't1' }, { id: 't2' }] });
    render(<BusinessHomePage />);
    expect(screen.queryByTestId('b-tile-checked')).not.toBeInTheDocument();
    const tile = screen.getByTestId('b-tile-chats');
    expect(within(tile).getByText('2')).toBeInTheDocument();
    expect(tile).toHaveAttribute('href', '/b/threads');
  });

  it('leads to the unfiltered lists from the two headline tiles', () => {
    mockBusiness = businessValue([insight('a', 'high')], [recommendation('r1', 1)]);
    render(<BusinessHomePage />);
    expect(hrefOfTile('insights')).toBe('/b/insights');
    expect(hrefOfTile('recommendations')).toBe('/b/recommendations');
  });

  it('marks a count that is only a floor, and says so under the bar', () => {
    // The list endpoint pages at 50 and there is no count endpoint, so a
    // first page that filled is a floor — a project with 300 insights must
    // not read as a project with 50.
    mockBusiness = businessValue(
      Array.from({ length: 50 }, (_, i) => insight(`i${i}`, 'critical')),
      [],
      { complete: false },
    );
    render(<BusinessHomePage />);
    expect(within(screen.getByTestId('b-tile-insights')).getByText('50+')).toBeInTheDocument();
    expect(screen.getByText(/Across the newest 50/)).toBeInTheDocument();
  });

  it('claims an exact count only when the whole set is in hand', () => {
    mockBusiness = businessValue([insight('a', 'critical')], []);
    render(<BusinessHomePage />);
    expect(within(screen.getByTestId('b-tile-insights')).getByText('1')).toBeInTheDocument();
    expect(screen.queryByText(/Open Insights to load the rest/)).not.toBeInTheDocument();
  });

  it('counts top-priority actions on the recommendations tile', () => {
    mockBusiness = businessValue(
      [insight('a', 'low')],
      [recommendation('r1', 1), recommendation('r2', 1), recommendation('r3', 2)],
    );
    render(<BusinessHomePage />);
    const tile = screen.getByTestId('b-tile-recommendations');
    expect(within(tile).getByText('3')).toBeInTheDocument();
    expect(within(tile).getByText('2 top priority')).toBeInTheDocument();
  });
});

describe('the severity breakdown', () => {
  it('gives every band a door into that one severity', () => {
    mockBusiness = businessValue(
      [insight('a', 'critical'), insight('b', 'high'), insight('c', 'high'), insight('d', 'low')],
      [],
    );
    render(<BusinessHomePage />);
    expect(screen.getByTestId('b-severity-legend-critical')).toHaveAttribute(
      'href',
      '/b/insights?severity=critical',
    );
    expect(screen.getByTestId('b-severity-legend-high')).toHaveAttribute('href', '/b/insights?severity=high');
    expect(screen.getByTestId('b-severity-legend-low')).toHaveAttribute('href', '/b/insights?severity=low');
    // A band with nothing in it is not drawn, so it cannot lead anywhere empty.
    expect(screen.queryByTestId('b-severity-legend-medium')).not.toBeInTheDocument();
  });
});

describe('an empty project', () => {
  it('says nothing has been found rather than offering empty tiles', () => {
    mockBusiness = businessValue([], []);
    render(<BusinessHomePage />);
    expect(screen.getByTestId('b-home-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('b-stat-tiles')).not.toBeInTheDocument();
  });

  it('distinguishes "nothing here" from "nothing this build could read"', () => {
    // Telling that reader to go and run a discovery sends them after one
    // that has already run.
    mockBusiness = businessValue([], []);
    (mockBusiness as { insights: { unreadable: number } }).insights.unreadable = 2;
    render(<BusinessHomePage />);
    expect(screen.getByTestId('b-home-unreadable')).toBeInTheDocument();
  });
});

describe('the top of Home without bots', () => {
  it('names the project', () => {
    mockBusiness = businessValue([insight('a', 'high')], []);
    render(<BusinessHomePage />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Acme Retail');
  });

  it('offers questions drawn from what matters most, each anchored to it', () => {
    mockBusiness = businessValue([insight('worst', 'critical')], [recommendation('top', 1)]);
    render(<BusinessHomePage />);
    const chips = screen.getAllByRole('link').filter((a) => a.textContent?.startsWith('Why: '));
    expect(chips.length).toBeGreaterThan(0);
    expect(chips[0].getAttribute('href')).toContain('seed_type=insight');
    expect(chips[0].getAttribute('href')).toContain('seed_id=worst');
  });
});
