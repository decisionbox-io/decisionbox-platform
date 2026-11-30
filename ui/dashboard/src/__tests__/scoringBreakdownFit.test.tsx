/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import InsightDetailPage from '@/app/projects/[id]/discoveries/[runId]/insights/[insightId]/page';
import RecommendationDetailPage from '@/app/projects/[id]/discoveries/[runId]/recommendations/[recommendationId]/page';

// The scoring breakdown is framed in a Card on both detail pages, and Mantine's
// Card clips rather than scrolls. So the breakdown must not ask for more width
// than its container can give it.
//
// It used to ask for a hard `minWidth: 260`. Measured in Chromium at a 480px
// viewport: the card was 210px around 300px of breakdown, 19 leaf nodes sat
// outside it, and `scrollLeft` stayed 0 -- `overflow: hidden` offers a reader
// no way to move it. The lines lost were the bottom of the derivation ("Act
// now", the composed score), which is the part someone opens the page for.
//
// The floor was the component trying to size its own container. Each container
// states its width instead -- the hover cards via the same token, as the two
// legacy badges already did with a literal -- and the breakdown fits what it
// is given. So what this pins is that the breakdown carries NO width floor
// where it is framed in a card: a floor reintroduced there is the clip coming
// back, and the derivation's last line is the part that goes.
//
// jsdom has no layout, so the fit itself is measured against the running stack
// on each image rebuild, not here.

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

describe('a scoring breakdown framed in a card can fit it', () => {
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

  async function breakdownIn(page: React.ReactElement) {
    wrap(page);
    const card = await waitFor(() => screen.getByTestId('scoring-card'));
    // The breakdown's own root, not the card's: the card is Mantine's and
    // carries no width of its own.
    const root = card.querySelector('[data-testid="priority-label"]')?.parentElement;
    expect(root).toBeTruthy();
    return root as HTMLElement;
  }

  it('on the insight detail page', async () => {
    api.getDiscoveryById.mockResolvedValue({
      id: 'r1', project_id: 'p1', insights: [insight()], recommendations: [],
    });
    const root = await breakdownIn(<InsightDetailPage />);
    expect(root.style.minWidth).toBe('');
    expect(root.style.maxWidth).toBe('var(--db-scoring-breakdown-width)');
  });

  it('on the recommendation detail page', async () => {
    api.getDiscoveryById.mockResolvedValue({
      id: 'r1', project_id: 'p1', insights: [insight()], recommendations: [recommendation()],
    });
    const root = await breakdownIn(<RecommendationDetailPage />);
    expect(root.style.minWidth).toBe('');
    expect(root.style.maxWidth).toBe('var(--db-scoring-breakdown-width)');
  });
});
