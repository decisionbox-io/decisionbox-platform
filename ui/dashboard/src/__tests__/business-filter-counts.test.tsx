/**
 * @jest-environment jsdom
 */

/**
 * What a filter chip's number means (#519).
 *
 * One rule: click me, and this is what you get. Counting each dimension over
 * the whole loaded list instead put "Geographic performance 7" next to a High
 * filter that left three of them — a number for a list the reader could not
 * reach.
 */

import '@testing-library/jest-dom';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import FindingsList from '@/components/business/findings/FindingsList';
import { EMPTY_SET, followedBy } from '@/lib/business/finding-set';
import type { BusinessFinding, Severity } from '@/lib/business/finding';

let mockQuery = new URLSearchParams();
// The chips write the address with the native call, not a router
// navigation — see the comment on the effect that does it.
const wroteAddress = jest.fn();
const nativeReplaceState = window.history.replaceState.bind(window.history);
window.history.replaceState = ((state: unknown, title: string, url?: string) => {
  if (url !== undefined) wroteAddress(url);
  return nativeReplaceState(state as never, title, url);
}) as typeof window.history.replaceState;
jest.mock('next/navigation', () => ({
  useSearchParams: () => mockQuery,
  usePathname: () => '/b/insights',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock('@/lib/readState', () => ({ useReadSet: () => new Set<string>(), markRead: jest.fn() }));
jest.mock('@/lib/business/last-read', () => ({ readLastOpened: () => null, rememberLastOpened: jest.fn() }));

let mockBusiness: unknown;
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => mockBusiness,
}));

function insight(
  id: string,
  severity: Severity,
  area: string,
  checked = false,
): BusinessFinding {
  return {
    id,
    kind: 'insight',
    headline: `Insight ${id}`,
    description: '',
    severity,
    analysisArea: area,
    actions: [],
    relatedInsightIds: [],
    validation: checked ? { combined: 'confirmed' } : undefined,
  };
}

// Three geographic insights, one of them High; two pricing, both High.
const FINDINGS = [
  insight('g1', 'high', 'geographic_performance'),
  insight('g2', 'low', 'geographic_performance'),
  insight('g3', 'low', 'geographic_performance', true),
  insight('p1', 'high', 'pricing'),
  insight('p2', 'high', 'pricing', true),
];

function value(findings: BusinessFinding[]) {
  return {
    projectId: '6a8f4e5c3ac07d0f268a2bc1',
    insights: followedBy(EMPTY_SET, findings, { complete: true, consumed: findings.length, unreadable: 0 }),
    recommendations: EMPTY_SET,
    errorFor: () => null,
    loadingFor: () => false,
    reloadFindings: jest.fn(),
    loadMore: jest.fn(),
  };
}

function renderList() {
  return render(
    <MantineProvider>
      <FindingsList kind="insight" />
    </MantineProvider>,
  );
}

beforeEach(() => {
  mockQuery = new URLSearchParams();
  mockBusiness = value(FINDINGS);
  // The chips write the live address, and jsdom keeps it between tests —
  // so each one starts on an unfiltered list.
  window.history.replaceState({}, '', '/b/insights');
  wroteAddress.mockClear();
});

describe('a chip’s number', () => {
  it('counts the whole list when nothing else is filtered', () => {
    renderList();
    expect(screen.getByTestId('b-filter-area-geographic_performance')).toHaveTextContent('3');
    expect(screen.getByTestId('b-filter-severity-high')).toHaveTextContent('3');
    expect(screen.getByTestId('b-filter-checked')).toHaveTextContent('2');
  });

  it('counts what the OTHER filters leave', async () => {
    // Can's report: High selected, "Geographic performance 7" clicked, three
    // cards shown. The number has to be the three.
    renderList();
    await userEvent.click(screen.getByTestId('b-filter-severity-high'));
    expect(screen.getByTestId('b-filter-area-geographic_performance')).toHaveTextContent('1');
    expect(screen.getByTestId('b-filter-area-pricing')).toHaveTextContent('2');
    // And the severity chips now count within nothing else, so they are
    // unchanged — there is no area filter on.
    expect(screen.getByTestId('b-filter-severity-high')).toHaveTextContent('3');
  });

  it('matches the list it opens, in both directions', async () => {
    renderList();
    await userEvent.click(screen.getByTestId('b-filter-area-geographic_performance'));
    // Severity counts now describe the geographic insights only.
    expect(screen.getByTestId('b-filter-severity-high')).toHaveTextContent('1');
    expect(screen.getByTestId('b-filter-severity-low')).toHaveTextContent('2');
    expect(screen.getByTestId('b-filter-checked')).toHaveTextContent('1');
    // And the cards agree.
    expect(screen.getAllByTestId(/^b-finding-/)).toHaveLength(3);
    await userEvent.click(screen.getByTestId('b-filter-severity-high'));
    expect(screen.getAllByTestId(/^b-finding-/)).toHaveLength(1);
  });

  it('hides a chip that would show nothing, and keeps the one in force', async () => {
    // A dead end is worse than a missing chip — but the filter in force has
    // to stay, or there is no way to switch it off.
    mockBusiness = value([insight('g1', 'high', 'geographic_performance'), insight('p1', 'low', 'pricing')]);
    renderList();
    await userEvent.click(screen.getByTestId('b-filter-severity-high'));
    expect(screen.queryByTestId('b-filter-area-pricing')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-filter-severity-high')).toBeInTheDocument();
  });
});

describe('a chip and the address', () => {
  it('puts the filter in the address, so Back comes back to it', async () => {
    // Both ways out of a finding have to agree: the card's link already
    // carries the filter, and the browser's Back returns to this screen's
    // history entry — which, with the chips held only in state, was the
    // whole list.
    renderList();
    await userEvent.click(screen.getByTestId('b-filter-severity-high'));
    expect(wroteAddress).toHaveBeenLastCalledWith('/b/insights?severity=high');
    await userEvent.click(screen.getByTestId('b-filter-area-pricing'));
    expect(wroteAddress).toHaveBeenLastCalledWith('/b/insights?severity=high&area=pricing');
  });

  it('empties it again when the filters are cleared', async () => {
    mockQuery = new URLSearchParams('severity=high');
    window.history.replaceState({}, '', '/b/insights?severity=high');
    renderList();
    await userEvent.click(screen.getByTestId('b-filter-severity-high'));
    expect(wroteAddress).toHaveBeenLastCalledWith('/b/insights');
  });

  it('writes it again after the reader left the list and came back', async () => {
    // Remembering the last value written instead of reading the address
    // made this look fixed and leave it broken: pick High, go back to the
    // unfiltered list from the sidebar, pick High again — the cards
    // filtered and the address did not.
    renderList();
    await userEvent.click(screen.getByTestId('b-filter-severity-high'));
    expect(wroteAddress).toHaveBeenLastCalledWith('/b/insights?severity=high');
    // The sidebar's Insights link: the list screen again, unfiltered.
    cleanup();
    window.history.replaceState({}, '', '/b/insights');
    wroteAddress.mockClear();
    renderList();
    await userEvent.click(screen.getByTestId('b-filter-severity-high'));
    expect(wroteAddress).toHaveBeenLastCalledWith('/b/insights?severity=high');
  });

  it('keeps the project a mirrored link named', async () => {
    // Replacing the whole query string dropped `p`, and the shared
    // project cookie then decided which findings a reload showed.
    mockQuery = new URLSearchParams('p=6a8f4e5c3ac07d0f268a2bc1');
    window.history.replaceState({}, '', '/b/insights?p=6a8f4e5c3ac07d0f268a2bc1');
    wroteAddress.mockClear();
    renderList();
    await userEvent.click(screen.getByTestId('b-filter-severity-high'));
    expect(wroteAddress).toHaveBeenLastCalledWith(
      '/b/insights?p=6a8f4e5c3ac07d0f268a2bc1&severity=high',
    );
  });

  it('writes nothing for a list that arrived filtered', () => {
    // The address already says it — rewriting it with itself is work for
    // nothing, and this screen renders on every chip count.
    mockQuery = new URLSearchParams('severity=high');
    window.history.replaceState({}, '', '/b/insights?severity=high');
    wroteAddress.mockClear();
    renderList();
    expect(wroteAddress).not.toHaveBeenCalled();
  });
});

describe('the count line', () => {
  // Can, 22 Dec: each count is a link to just those findings, and the
  // project overview is no longer folded beside them.
  it('shows each count as a link to exactly those findings', async () => {
    renderList();
    expect(screen.getByTestId('b-list-count')).toHaveTextContent('5 insights · 3 need your attention · 2 checked');
    expect(screen.queryByTestId('b-project-overview-toggle')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('b-count-attention'));
    expect(screen.getAllByTestId(/^b-finding-/).map((el) => el.getAttribute('data-testid'))).toEqual(
      expect.arrayContaining(['b-finding-g1', 'b-finding-p1', 'b-finding-p2']),
    );
    expect(screen.getAllByTestId(/^b-finding-/)).toHaveLength(3);
    expect(screen.getByTestId('b-count-attention')).toHaveAttribute('aria-pressed', 'true');
    expect(wroteAddress).toHaveBeenLastCalledWith('/b/insights?severity=attention');

    await userEvent.click(screen.getByTestId('b-count-checked'));
    expect(screen.getAllByTestId(/^b-finding-/)).toHaveLength(2);

    // The first count is the whole list, every filter off.
    await userEvent.click(screen.getByTestId('b-count-all'));
    expect(screen.getAllByTestId(/^b-finding-/)).toHaveLength(5);
    expect(screen.getByTestId('b-count-all')).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps "need your attention" when the address says so', () => {
    mockQuery = new URLSearchParams('severity=attention');
    renderList();
    expect(screen.getAllByTestId(/^b-finding-/)).toHaveLength(3);
  });
});
