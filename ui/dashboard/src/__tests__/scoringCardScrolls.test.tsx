/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import InsightDetailPage from '@/app/projects/[id]/discoveries/[runId]/insights/[insightId]/page';
import RecommendationDetailPage from '@/app/projects/[id]/discoveries/[runId]/recommendations/[recommendationId]/page';

// The scoring breakdown carries a 260px floor, and the app shell gives the
// content column a `minWidth: 0` floor so a wide table scrolls inside its own
// wrapper rather than panning the page. On a narrow viewport those two meet:
// the card lands under 260px and Mantine's Card clips with no scrollbar.
//
// Measured in Chromium at a 480px viewport before this guard existed: the card
// was 210px wide around 300px of content, 19 leaf nodes sat outside it, and
// `scrollLeft` stayed 0 because `overflow: hidden` offers a reader no way to
// move it. The lines cut were the bottom of the derivation -- "Act now", the
// composed score -- which is the part someone opens this page for. Without the
// shell floor the column grew to 476px instead and nothing was cut, so this
// was a regression introduced by the floor, not a pre-existing narrow-screen
// quirk.
//
// jsdom has no layout, so this cannot re-measure that. What it pins is the
// decision: both pages that put the breakdown in a Card hand it a style that
// scrolls instead of clipping. The pixels are re-checked against the running
// stack when the image is rebuilt.

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1', runId: 'r1', insightId: 'i1', recommendationId: 'rec1' }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true, default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

function scoring() {
  return {
    confidence_band: 'holds',
    confidence_base: 1,
    confidence_score: 0.82,
    confidence_reason: 'Warehouse rows back the claim',
    confidence_docks: [],
    magnitude_score: 0.4,
    severity_band: 'severe',
    severity_score: 0.76,
    severity_driver: { kind: 'share', value: 0.21 },
    area_weight: 1,
    weight_source: 'default',
    priority_tier: 'act-now',
    priority_score: 0.79,
    risk_flags: ['payment-risk'],
    engine_version: 1,
  };
}

function insight() {
  return {
    id: 'i1', name: 'Swiftpay failures rose 7.1x', description: 'd',
    analysis_area: 'payments', severity: 'high', affected_count: 12,
    evidence_scoring: scoring(),
  };
}

function recommendation() {
  return {
    id: 'rec1', title: 'Retry declined cards', description: 'd',
    priority: 1, actions: [], related_insight_ids: ['i1'],
    evidence_scoring: scoring(),
  };
}

// These pages mount a crowd of children -- BookmarkButton, ValidationRouter,
// SimilarItems, QuestionsDrawer -- and each calls its own api method. Listing
// them here would make the test fail the next time one of them grows a call,
// for a reason that has nothing to do with what is being checked, so unknown
// methods auto-resolve and the two that matter are set per test.
jest.mock('@/lib/api', () => {
  const made: Record<string, jest.Mock> = {};
  return {
    api: new Proxy(made, {
      get(target, prop: string) {
        if (!(prop in target)) target[prop] = jest.fn().mockResolvedValue([]);
        return target[prop];
      },
    }),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { api } = require('@/lib/api');

function wrap(ui: React.ReactElement) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

describe('a scoring breakdown in a card scrolls rather than clipping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    api.getProject.mockResolvedValue({ id: 'p1', name: 'P' });
    // The breakdown looks up its engine to label the calibration a document
    // was scored under. An empty roster takes the path it already guards for
    // (no engine, no cutoff line) -- what the engine adds to the breakdown is
    // SeverityAndPriority.test.tsx's subject, not this one's, and a half-built
    // engine object here would crash on a field this test does not care about.
    api.getScoringEngines.mockResolvedValue({ current_version: 1, engines: [] });
  });

  it('on the insight detail page', async () => {
    api.getDiscoveryById.mockResolvedValue({
      id: 'r1', project_id: 'p1', insights: [insight()], recommendations: [],
    });
    wrap(<InsightDetailPage />);
    const card = await waitFor(() => screen.getByTestId('scoring-card'));
    expect(card).toHaveStyle({ overflowX: 'auto' });
  });

  it('on the recommendation detail page', async () => {
    api.getDiscoveryById.mockResolvedValue({
      id: 'r1', project_id: 'p1', insights: [insight()], recommendations: [recommendation()],
    });
    wrap(<RecommendationDetailPage />);
    const card = await waitFor(() => screen.getByTestId('scoring-card'));
    expect(card).toHaveStyle({ overflowX: 'auto' });
  });
});
