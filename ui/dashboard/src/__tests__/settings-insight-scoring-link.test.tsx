/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import SettingsPage from '@/app/projects/[id]/settings/page';

// The Advanced tab's Insight Scoring SECTION is the ONE thing the enterprise
// overlay adds to the community settings page (#527 R4.2), so it is the one
// thing worth a test here — and the gate is asserted in both directions,
// because a section that is always there and one that is never there both
// pass a test that only looks for its presence.
//
// It is a section rather than a link because the first build was a dimmed
// 12px anchor rendered straight after the schema-cache control, with no
// heading of its own: it read as a footnote to "Schema cache" and filed a
// scoring tool under a cache. So the heading is asserted here too, and that
// it belongs to the gate — a heading left outside it would leave an empty
// "Insight scoring" on a deployment that has no such feature.

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1' }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));
jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true, default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/projects/WarehouseConfigPanel', () => ({
  __esModule: true, default: () => <div>warehouse panel</div>,
}));
jest.mock('@/components/projects/ProvidersPanel', () => ({
  __esModule: true, default: () => <div>providers panel</div>,
}));
jest.mock('@/components/projects/LLMProvidersPanel', () => ({ LLMProvidersPanel: () => <div>llm panel</div> }));
jest.mock('@/components/projects/LayerModelsPanel', () => ({
  LayerModelsPanel: () => <div>models panel</div>,
  DEFAULT_LAYER: 'default',
}));
// The LLM tabs are not under test here; this is the shape the page reads,
// stubbed empty, so the page renders as far as the Advanced tab.
jest.mock('@/components/projects/useLLMConfig', () => ({
  useLLMConfig: () => ({
    loading: false, error: null, saving: false, savingModels: false, seeded: false,
    providers: [], entries: [], entryForms: [], setEntryForms: jest.fn(),
    layerModels: {}, savedLayerModels: {}, setLayerModels: jest.fn(), secrets: [],
    savedIds: [], savedEntries: [], savedGeneration: 0, discoveredModels: {},
    reportDiscoveredModels: jest.fn(), layersByProviderId: {}, validationError: null,
    validationTab: null, hasStoredDefaultModel: false, modelsTabBlocked: false,
    providersTabDirty: false, credentialsPending: [], credentialGeneration: 0,
    liveModels: {}, save: jest.fn(), saveModels: jest.fn(),
  }),
}));

let mockFeat = { enabled: true, loading: false };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => mockFeat,
}));

jest.mock('@/lib/api', () => ({
  ApiError: class extends Error { status = 0; },
  api: {
    getProject: jest.fn().mockResolvedValue({
      id: 'p1', name: 'Acme', domain: 'retail', category: 'c',
      warehouse: { provider: 'bigquery', datasets: [] },
    }),
    updateProject: jest.fn().mockResolvedValue({}),
    getProfileSchema: jest.fn().mockResolvedValue(null),
    getSchemaCacheInfo: jest.fn().mockResolvedValue({ cached: false }),
    listSchemaEdits: jest.fn().mockResolvedValue([]),
    listProviders: jest.fn().mockResolvedValue([]),
    getAppConfig: jest.fn().mockResolvedValue({ ai_config_managed: false }),
  },
}));

const wrap = () => render(<MantineProvider><SettingsPage /></MantineProvider>);

async function openAdvanced() {
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Advanced' })).toBeInTheDocument());
  await userEvent.click(screen.getByRole('tab', { name: 'Advanced' }));
}

describe("the Advanced tab's Insight Scoring link", () => {
  beforeEach(() => { mockFeat = { enabled: true, loading: false }; });

  it('is its own section, with a heading and a real control', async () => {
    wrap();
    await openAdvanced();
    const link = await screen.findByTestId('insight-scoring-link');
    // The wording and the destination, not merely that something rendered.
    expect(link).toHaveTextContent('Open scoring weights');
    expect(link).toHaveAttribute('href', '/projects/p1/settings/insight-scoring');
    // Its own heading -- the thing that stops it reading as a trailer on the
    // section above it.
    expect(screen.getByText('Insight scoring')).toBeInTheDocument();
  });

  it('is absent when the feature is not available', async () => {
    mockFeat = { enabled: false, loading: false };
    wrap();
    await openAdvanced();
    // The tab itself rendered, so the absence is the gate rather than a page
    // that failed to load.
    expect(screen.getByText('Danger zone')).toBeInTheDocument();
    expect(screen.queryByTestId('insight-scoring-link')).not.toBeInTheDocument();
    // The heading goes with it: a section whose gate removes only the control
    // leaves a title over nothing.
    expect(screen.queryByText('Insight scoring')).not.toBeInTheDocument();
  });

  it('is absent while the capabilities are still loading', async () => {
    mockFeat = { enabled: false, loading: true };
    wrap();
    await openAdvanced();
    expect(screen.queryByTestId('insight-scoring-link')).not.toBeInTheDocument();
    expect(screen.queryByText('Insight scoring')).not.toBeInTheDocument();
  });
});
