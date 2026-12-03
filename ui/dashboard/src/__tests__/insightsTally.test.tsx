/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import InsightsPage from '@/app/projects/[id]/insights/page';

// The project insights list carries the same priority tally as the run page,
// counted over a different set -- and WHICH set is the whole decision.
//
// It counts the FILTERED rows, after the restatement split: the array the
// table renders. The run page counts its run unfiltered, because a run is a
// fixed set of findings; this list is mostly filters, and a tally that ignored
// them would sit directly above rows it contradicted.
//
// So the assertion that matters is that it MOVES with the filters. A tally
// over the unfiltered set renders perfectly plausible numbers and is wrong,
// and no test of its mere presence can tell those two apart.
//
// Its own file rather than an addition to insightListParity: that suite's
// fixture is deliberately ONE finding, and its assertions are single-element
// queries that a second row breaks.

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1' }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true, default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// Built INSIDE the api mock factory: `jest.mock` is hoisted above every
// const in this file, so a fixture declared out here is still in the temporal
// dead zone when the factory runs.
jest.mock('@/lib/api', () => {
  const insight = (over: Record<string, unknown>, scoring: Record<string, unknown>) => ({
    id: 'i', name: 'n', description: 'd',
    analysis_area: 'payment-failure-analysis',
    severity: 'high', confidence: 0.9,
    discovered_at: '2026-11-26T00:00:00Z',
    validation: { combined: 'confirmed' },
    evidence_scoring: {
      confidence_band: 'high', confidence_score: 0.9,
      severity_band: 'high', severity_score: 1, magnitude_score: 1,
      priority_tier: 'critical', priority_score: 3.2,
      engine_version: 1,
      ...scoring,
    },
    ...over,
  });

  // Two findings in different tiers AND different severity bands, so a
  // severity filter removes exactly one and the tally has somewhere to move.
  const actNow = insight({ id: 'i1', name: 'Swiftpay failures rose 7.1x', severity: 'high' }, {});
  const lowOne = insight(
    { id: 'i2', name: 'Mobile checkout converts below desktop', severity: 'low' },
    { severity_band: 'low', priority_tier: 'low', priority_score: 0.4 },
  );
  // Enough low-severity filler to make the list two pages (pageSize is 20), so
  // a reader can be ON page two when a filter narrows it to one. Without that
  // the pagination reset is untestable: the test passes either way.
  // A restatement of `lowOne`: hidden by default, revealed by the toggle. With
  // no such row every tally test passed whether the count was taken before or
  // after the split.
  const restated = insight(
    { id: 'i3', name: 'Mobile checkout converts below desktop (restated)',
      severity: 'low', duplicate_of: 'i2' },
    { severity_band: 'low', priority_tier: 'low', priority_score: 0.4 },
  );
  // A document from before the scorer: an unverifiable VERDICT and no scoring
  // block, which the tally must still count as unverifiable.
  const legacyUnverifiable = {
    id: 'i4', name: 'Legacy finding nothing could check', description: 'd',
    analysis_area: 'payment-failure-analysis', severity: 'low', confidence: 0,
    discovered_at: '2026-11-26T00:00:00Z',
    validation: { combined: 'unverifiable' },
  };
  const filler = Array.from({ length: 21 }, (_, i) => insight(
    { id: `f${i}`, name: `Filler finding ${i}`, severity: 'low' },
    { severity_band: 'low', priority_tier: 'low', priority_score: 0.1 },
  ));

  return {
    ApiError: class extends Error { status = 0; },
    api: {
      getProject: jest.fn().mockResolvedValue({ id: 'p1', name: 'Acme', domain: 'd', category: 'c',
        // An embedding provider, so a typed query takes the SEMANTIC path.
        // Without one the guard below is unreachable and its test vacuous.
        embedding: { provider: 'openai' } }),
      listDiscoveries: jest.fn().mockResolvedValue([{
        id: 'd1', run_id: 'r1', project_id: 'p1', status: 'completed',
        created_at: '2026-11-26T00:00:00Z', discovery_date: '2026-11-26T00:00:00Z',
        insights: [actNow, lowOne, restated, legacyUnverifiable, ...filler], recommendations: [],
      }]),
      getDiscoveryById: jest.fn().mockResolvedValue(null),
      listFeedback: jest.fn().mockResolvedValue([]),
      listReadIDs: jest.fn().mockResolvedValue([]),
      searchInsights: jest.fn().mockResolvedValue({ results: [] }),
      markRead: jest.fn().mockResolvedValue({}),
    },
  };
});

const wrap = () => render(<MantineProvider><InsightsPage /></MantineProvider>);

describe('the project insights list tallies the rows it is showing', () => {
  it('counts every tier, then follows a severity filter', async () => {
    wrap();
    await waitFor(() => expect(screen.getByText(/Swiftpay failures rose/)).toBeInTheDocument());

    // One Act-now finding, and 22 in the low tier (one named, 21 filler).
    const tally = screen.getByTestId('tier-tally');
    expect(within(tally).getByTestId('tier-tally-critical')).toHaveTextContent('1');
    expect(within(tally).getByTestId('tier-tally-low')).toHaveTextContent('22');

    // Filter to High severity. Only the critical-tier finding survives, so a
    // tally describing the list has to drop the other to zero -- and the row
    // really is gone, which is what makes the zero a filtered count rather
    // than a tally that failed to render.
    await userEvent.click(screen.getByRole('button', { name: 'High' }));
    await waitFor(() => {
      expect(screen.queryByText(/Mobile checkout converts/)).not.toBeInTheDocument();
    });
    const after = screen.getByTestId('tier-tally');
    expect(within(after).getByTestId('tier-tally-low')).toHaveTextContent('0');
    expect(within(after).getByTestId('tier-tally-critical')).toHaveTextContent('1');
  });
});

// The tally is NOT rendered over semantic-search results: those come from the
// search API, whose items carry no scoring block, so every row would report as
// "not graded".
//
// Needs an embedding-enabled project and a query that actually returns hits --
// with neither, the guard is unreachable and a test of it passes against a
// build that has no guard at all.
describe('the tally is withheld from semantic-search results', () => {
  it('disappears when search results replace the local list', async () => {
    const { api } = jest.requireMock('@/lib/api');
    api.searchInsights.mockResolvedValue({
      results: [{
        id: 'i1', type: 'insight', score: 0.9,
        name: 'Swiftpay failures rose 7.1x', description: 'd',
        severity: 'high', analysis_area: 'payment-failure-analysis',
        discovery_id: 'd1', discovered_at: '2026-11-26T00:00:00Z',
      }],
    });

    wrap();
    // The local list, with its tally.
    await waitFor(() => expect(screen.getByTestId('tier-tally')).toBeInTheDocument());

    await userEvent.type(screen.getByPlaceholderText(/Semantic search insights/), 'swiftpay');

    // The hits are shown, and the tally is gone with the list it described.
    await waitFor(() => expect(api.searchInsights).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('tier-tally')).not.toBeInTheDocument());
  });
});

// The severity chips reset to page 1, as the validation filter and the
// restated toggle already did.
//
// This has to START on page two: narrowing from page one passes whether or not
// the reset is there, which is how the gap survived. From page two, without
// the reset `paged` is empty -- an empty table under a tally stating how many
// findings are in it.
describe('a severity filter returns the reader to page one', () => {
  it('shows the matching row rather than an empty page', async () => {
    wrap();
    await waitFor(() => expect(screen.getByTestId('tier-tally')).toBeInTheDocument());

    // Page two of the unfiltered list, via the numbered control.
    await userEvent.click(screen.getByRole('button', { name: '2' }));
    await waitFor(() => {
      expect(screen.queryByText(/Swiftpay failures rose/)).not.toBeInTheDocument();
    });

    // One High finding exists, so filtering leaves a single page.
    await userEvent.click(screen.getByRole('button', { name: 'High' }));
    expect(await screen.findByText(/Swiftpay failures rose/)).toBeInTheDocument();
  });
});

// The tally counts the rows the table shows, which means AFTER the restatement
// split: a restatement is one subject reported twice, and counting the hidden
// copy would double it.
describe('the tally follows the restatement toggle', () => {
  it('excludes a hidden restatement and includes it once revealed', async () => {
    wrap();
    await waitFor(() => expect(screen.getByTestId('tier-tally')).toBeInTheDocument());

    const before = screen.getByTestId('tier-tally-low').textContent;
    await userEvent.click(screen.getByRole('button', { name: /restat/i }));

    await waitFor(() => {
      expect(screen.getByTestId('tier-tally-low').textContent).not.toBe(before);
    });
    // One more, not two: exactly the restatement that was hidden.
    const n = (t: string | null) => Number((t ?? '').replace(/\D+/g, ''));
    expect(n(screen.getByTestId('tier-tally-low').textContent)).toBe(n(before) + 1);
  });
});

// A document from before the scorer has a stored verdict and no scoring block.
// Reading the confidence band alone reported zero unverifiable on a list made
// entirely of such rows.
describe('the tally counts an unverifiable verdict with no scoring block', () => {
  it('reports it as unverifiable, and still ungraded for priority', async () => {
    wrap();
    await waitFor(() => expect(screen.getByTestId('tier-tally')).toBeInTheDocument());

    expect(screen.getByTestId('tier-tally-unverifiable')).toHaveTextContent('1 unverifiable');
    // A verdict is not a tier: it stays out of the graded counts.
    expect(screen.getByTestId('tier-tally-ungraded')).toHaveTextContent('1 not graded');
  });
});
