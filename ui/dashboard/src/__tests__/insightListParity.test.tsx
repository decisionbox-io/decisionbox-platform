/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import InsightsPage from '@/app/projects/[id]/insights/page';
import RunPage from '@/app/projects/[id]/discoveries/[runId]/page';

// The same findings are listed in two places: the project's insights page and
// the page for the run that produced them. A reader moving between them is
// looking at one set of documents, so a column that exists on one and not the
// other is not a difference in emphasis — it is one of the two lists quietly
// withholding something.
//
// The defect this guards was not a component behaving wrongly but a component
// never being CALLED: the business-risk chips were added to the project list
// when the weighting work landed and not to the run page, so for one release
// the kind of risk a finding carried was visible on one screen and absent on
// the other — 20 chips against 0, on the same twenty findings. Nothing failed,
// because the chips' own tests were about the chips.
//
// So both pages are rendered here rather than scanned as source: a source
// check still passes for a call behind an always-false condition, or one
// handed no scoring, both of which render nothing.

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1', runId: 'r1' }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true, default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

function scoredInsight() {
  return {
  id: 'i1',
  name: 'Swiftpay failures rose 7.1x',
  description: 'd',
  analysis_area: 'payment-failure-analysis',
  severity: 'high',
  confidence: 0.95,
  affected_count: 2803,
  discovered_at: '2026-11-26T00:00:00Z',
  validation: { combined: 'confirmed' },
  evidence_scoring: {
    confidence_band: 'high', confidence_score: 0.95,
    severity_band: 'high', severity_score: 1, magnitude_score: 1,
    // A REAL driver, for the same reason the affected count below is non-zero:
    // `driverSummary` returns '' for an absent driver, so a fixture without
    // one renders no figure whether or not the list asks for it, and the
    // driver assertion would pass against a list that still showed it.
    severity_driver: { kind: 'share', figure: { display: '34.00%', value: 0.34 } },
    priority_tier: 'critical', priority_score: 3.2,
    risk_flags: ['payment-risk', 'revenue-leak'],
    engine_version: 1,
    },
  };
}

function discoveryRef() {
  return {
    id: 'd1', run_id: 'r1', project_id: 'p1', status: 'completed',
    created_at: '2026-11-26T00:00:00Z',
    insights: [scoredInsight()], recommendations: [],
  };
}

jest.mock('@/lib/api', () => ({
  ApiError: class extends Error { status = 0; },
  api: {
    getProject: jest.fn().mockResolvedValue({ id: 'p1', name: 'Acme', domain: 'd', category: 'c' }),
    listDiscoveries: jest.fn().mockResolvedValue([discoveryRef()]),
    getDiscoveryById: jest.fn().mockResolvedValue(discoveryRef()),
    listFeedback: jest.fn().mockResolvedValue([]),
    listReadIDs: jest.fn().mockResolvedValue([]),
    listExplorationSteps: jest.fn().mockResolvedValue([]),
    listAnalysisSteps: jest.fn().mockResolvedValue([]),
    listValidationResults: jest.fn().mockResolvedValue([]),
    getRecommendationLog: jest.fn().mockResolvedValue(null),
    listProjectQuestions: jest.fn().mockResolvedValue([]),
    searchInsights: jest.fn().mockResolvedValue({ results: [] }),
    markRead: jest.fn().mockResolvedValue({}),
  },
}));
const wrap = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);

describe('both insight lists show the row its own business-risk flags', () => {
  it.each([
    ['the project insights list', () => <InsightsPage />],
    ['the discovery run page', () => <RunPage />],
  ])('%s', async (_name, Page) => {
    wrap(<Page />);
    await waitFor(() => expect(screen.getByText(/Swiftpay failures rose/)).toBeInTheDocument());

    // The category as authored, not a humanised form: in a list the chip sits
    // beside the analysis-area id and two spellings read as two kinds of thing.
    expect(screen.getByTestId('risk-flag-payment-risk')).toHaveTextContent('payment-risk');
    expect(screen.getByTestId('risk-flag-revenue-leak')).toHaveTextContent('revenue-leak');
  });
});

// The severity DRIVER figure -- the measured input the band came from, e.g.
// "34.00%" -- belongs to neither list.
//
// It was on the run page and not the project list, for the same findings: one
// list carried a number the other did not, and the number is an input to
// severity rather than severity itself, so a reader moving between them had to
// work out which of the two was telling them more. It is still on the insight
// detail page, which has room and is where the derivation lives.
//
// Asserted in both directions on both pages, because the parity test that was
// meant to catch exactly this class did not: it checked the columns that had
// been ADDED to one list and not the other, and this was a column neither
// list should have.
describe('neither insight list shows the severity driver figure', () => {
  it.each([
    ['the project insights list', () => <InsightsPage />],
    ['the discovery run page', () => <RunPage />],
  ])('%s', async (_name, Page) => {
    wrap(<Page />);
    await waitFor(() => expect(screen.getByText(/Swiftpay failures rose/)).toBeInTheDocument());

    expect(screen.queryByTestId('severity-driver')).not.toBeInTheDocument();
    // The band itself IS there, so the absence is a choice rather than a cell
    // that failed to render.
    expect(screen.getByTestId('severity-band')).toBeInTheDocument();
  });
});

// The affected count is a model-authored integer with no population
// denominator behind it, so it ranked nothing and measured nothing -- it is
// stored and served, and no longer shown. Both lists, in one place, because
// the two tables are hand-rolled and a header removed without its cell (or
// the other way round) shifts every column after it.
//
// The fixture's count is 2,803 and non-zero on purpose: a zero one would make
// this pass with the column still there, since the cell rendered an em dash
// for it.
describe('neither insight list shows the affected count', () => {
  it.each([
    ['the project insights list', () => <InsightsPage />],
    ['the discovery run page', () => <RunPage />],
  ])('%s', async (_name, Page) => {
    wrap(<Page />);
    await waitFor(() => expect(screen.getByText(/Swiftpay failures rose/)).toBeInTheDocument());

    expect(screen.queryByText('2,803')).not.toBeInTheDocument();
    expect(screen.queryByText(/affected/i)).not.toBeInTheDocument();

    // And it is gone from the sort picker, which otherwise offers an order
    // nothing on screen explains.
    await userEvent.click(screen.getByText(/^Sort:/));
    expect(screen.queryByText('Users affected')).not.toBeInTheDocument();
    expect(screen.getByText(/^Sort:/)).toHaveTextContent('Sort: Priority');
  });
});
