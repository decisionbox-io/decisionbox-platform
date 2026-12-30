/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import PackGenWizardPage from '@/app/projects/[id]/generate/page';

// next/navigation hooks the wizard uses.
const mockReplace = jest.fn();
const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'proj-1' }),
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  useSearchParams: () => ({ get: () => null }),
}));

// The wizard is now plan/license-gated on pack-gen; render as available so the
// wizard steps render (the gating itself is covered by the capabilities tests).
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: true, loading: false }),
}));

// Heavy child panels — replaced with markers so the wizard renders without
// their own data-fetching. useKnowledgeSourcesPanel dynamically imports the
// sources panel, so this mock also feeds that dynamic import.
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
// Records the props the wizard hands the panel, so the shared LLM-config
// lifecycle is observable.
const providersPanelProps: Record<string, unknown>[] = [];
jest.mock('@/components/projects/ProvidersPanel', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    providersPanelProps.push(props);
    return <div>ProvidersPanel</div>;
  },
}));
jest.mock('@/components/projects/WarehouseConfigPanel', () => ({
  __esModule: true,
  default: () => <div>WarehouseConfigPanel</div>,
}));
jest.mock('@/components/projects/FileIngestionPanel', () => ({
  __esModule: true,
  default: () => <div>FileIngestionPanel</div>,
}));
jest.mock('@/lib/ingestion-api', () => ({
  ingestionApi: {
    get: jest.fn().mockResolvedValue(null),
    capability: jest.fn().mockResolvedValue(false),
  },
}));
// The wizard gates the Knowledge Sources step on sourcesApi.capability(); mock
// it available so the panel renders (the KnowledgeSourcesPanel itself is stubbed
// below). A deployment with sources off is covered in sources-api.test.ts.
jest.mock('@/lib/sources-api', () => ({
  sourcesApi: {
    capability: jest.fn().mockResolvedValue(true),
  },
}));
jest.mock('@/components/projects/KnowledgeSourcesPanel', () => ({
  __esModule: true,
  default: () => <div>KnowledgeSourcesPanelMarker</div>,
}));
jest.mock('@/components/SchemaIndexPanel', () => ({
  SchemaIndexPanel: () => <div>SchemaIndexPanel</div>,
}));
jest.mock('@/components/projects/LayerModelsPanel', () => ({
  LayerModelsPanel: () => <div>LayerModelsPanel</div>,
  DEFAULT_LAYER: 'default',
}));
// save() reports whether it WROTE: the wizard advances only on true, so a
// stub resolving undefined would stall the walk below — which is the bug the
// boolean exists to catch. Mutable so one test can make the save fail.
const llmSaveResult = { ok: true };
const llmSave = jest.fn(() => Promise.resolve(llmSaveResult.ok));
// The onSaved the page hands the hook. Captured so the test can fire it, as a
// real save does.
const llmOnSaved: { fn?: (p: unknown) => void } = {};
jest.mock('@/components/projects/useLLMConfig', () => ({
  useLLMConfig: (_id: string, onSaved?: (p: unknown) => void) => ({
    ...((llmOnSaved.fn = onSaved), {}),
    loading: false, error: null, saving: false, seeded: false, configured: true,
    providers: [], entryForms: [], setEntryForms: jest.fn(),
    layerModels: { default: { provider_id: 'default', model: 'opus' } },
    setLayerModels: jest.fn(), secrets: [], savedIds: ['default'],
    layersByProviderId: {}, validationError: null,
    save: llmSave,
    entries: [{ id: 'default', provider: 'bedrock' }],
  }),
}));

// API clients.
jest.mock('@/lib/api', () => ({
  api: {
    listLLMProviders: jest.fn().mockResolvedValue([]),
    getAppConfig: jest.fn(),
    reindexSchema: jest.fn(),
    updateProject: jest.fn(),
    setSecret: jest.fn(),
    deleteProject: jest.fn(),
  },
}));
jest.mock('@/lib/packgen-api', () => {
  const actual = jest.requireActual('@/lib/packgen-api');
  return {
    ...actual,
    packGenApi: { ...actual.packGenApi, getProject: jest.fn() },
  };
});

import { api } from '@/lib/api';
import { packGenApi, PROJECT_STATE_PACK_GENERATION_PENDING } from '@/lib/packgen-api';

// A freshly created pack-gen draft: pending state, generate_pack set, and —
// crucially — empty llm/embedding (the managed-mode preset has not been
// materialized onto the doc). This is exactly the state that used to dead-end
// the wizard on managed deployments.
function draftProject() {
  return {
    id: 'proj-1',
    name: 'Acme',
    state: PROJECT_STATE_PACK_GENERATION_PENDING,
    generate_pack: { enabled: true, pack_name: 'Acme Pack', pack_slug: 'acme-pack' },
    llm: { provider: '', model: '', config: {} },
    embedding: { provider: '', model: '', config: {} },
    warehouse: { provider: '', datasets: [] },
  };
}

function renderWizard() {
  return render(
    <MantineProvider>
      <PackGenWizardPage />
    </MantineProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  providersPanelProps.length = 0;
  llmSaveResult.ok = true;
  (packGenApi.getProject as jest.Mock).mockResolvedValue(draftProject());
});

describe('pack-gen wizard — managed-inference mode', () => {
  beforeEach(() => {
    (api.getAppConfig as jest.Mock).mockResolvedValue({ ai_config_managed: true });
  });

  it('drops the LLM/embedding and models steps entirely', async () => {
    renderWizard();
    // First rendered step is Knowledge sources.
    expect(await screen.findByText('Knowledge sources')).toBeInTheDocument();
    expect(screen.queryByText('LLM + embedding')).not.toBeInTheDocument();
    expect(screen.queryByText('Models')).not.toBeInTheDocument();
  });

  it('renders the sources panel (no "configure providers first" dead-end) despite empty llm/embedding', async () => {
    renderWizard();
    expect(await screen.findByText('KnowledgeSourcesPanelMarker')).toBeInTheDocument();
    expect(screen.queryByText('Configure providers first')).not.toBeInTheDocument();
  });

  it('does not gate Next on providersReady — Next is enabled on the first step', async () => {
    renderWizard();
    await screen.findByText('Knowledge sources');
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });
});

describe('pack-gen wizard — self-hosted mode (regression guard)', () => {
  beforeEach(() => {
    (api.getAppConfig as jest.Mock).mockResolvedValue({ ai_config_managed: false });
  });

  it('keeps the LLM/embedding and models steps', async () => {
    renderWizard();
    expect(await screen.findByText('LLM + embedding')).toBeInTheDocument();
    expect(screen.getByText('Models')).toBeInTheDocument();
    expect(screen.getByText('ProvidersPanel')).toBeInTheDocument();
  });

  it('still gates Next on the providers step until llm + embedding are saved', async () => {
    renderWizard();
    await screen.findByText('LLM + embedding');
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });
});

// The wizard's providers step writes the LLM provider entries and its next
// step reads them. Two instances of useLLMConfig load independently and
// neither reloads after the other saves, so on a fresh draft the Models step
// saw no entries at all — a validation error with Next disabled, and no way
// forward short of reloading the page. On an existing draft it was worse: the
// Models step's save wrote its stale copy back over the entries just saved.
describe('pack-gen wizard — one LLM configuration lifecycle', () => {
  beforeEach(() => {
    (api.getAppConfig as jest.Mock).mockResolvedValue({ ai_config_managed: false });
  });

  it('hands the providers step the wizard\'s own configuration instance', async () => {
    render(<MantineProvider><PackGenWizardPage /></MantineProvider>);
    await waitFor(() => expect(screen.getByText('ProvidersPanel')).toBeInTheDocument());

    const props = providersPanelProps[providersPanelProps.length - 1];
    expect(props.llmConfig).toBeDefined();
    // The same object the wizard itself reads, not a second one.
    expect((props.llmConfig as { save: unknown }).save).toBe(llmSave);
  });

  it('does not advance past the models step when the save fails', async () => {
    llmSaveResult.ok = false;
    // A draft whose providers step is already satisfied, so Next can reach
    // the models step at all.
    (packGenApi.getProject as jest.Mock).mockResolvedValue({
      ...draftProject(),
      llm: { provider: 'bedrock', model: 'opus', config: {} },
      embedding: { provider: 'bedrock', model: 'titan', config: {} },
    });
    render(<MantineProvider><PackGenWizardPage /></MantineProvider>);
    await waitFor(() => expect(screen.getByText('ProvidersPanel')).toBeInTheDocument());

    // Providers → Models.
    const next = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(next).toBeEnabled());
    await act(async () => { fireEvent.click(next); });
    await waitFor(() => expect(screen.getByText('LayerModelsPanel')).toBeInTheDocument());

    // Models → (refused). save() reports the failure as a notification; the
    // step must stay put rather than carry the user past values that were
    // never stored.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Next' })); });
    expect(llmSave).toHaveBeenCalled();
    expect(screen.getByText('LayerModelsPanel')).toBeInTheDocument();
  });
});

// The LLM half's save goes through the hook the PAGE owns, so whatever the
// page needs to do afterwards has to be attached there. Attaching it only to
// <ProvidersPanel> left the wizard's own copy of the project without its llm
// block after a successful save, so the providers step's Next stayed disabled
// with nothing the user could do about it.
describe('pack-gen wizard — a successful LLM save reaches the wizard', () => {
  beforeEach(() => {
    (api.getAppConfig as jest.Mock).mockResolvedValue({ ai_config_managed: false });
  });

  it('gives the shared configuration hook the page\'s save callback', async () => {
    render(<MantineProvider><PackGenWizardPage /></MantineProvider>);
    await waitFor(() => expect(screen.getByText('ProvidersPanel')).toBeInTheDocument());

    expect(typeof llmOnSaved.fn).toBe('function');
    // And the panel gets the same one, so the embedding half still works.
    const props = providersPanelProps[providersPanelProps.length - 1];
    expect(props.onSaved).toBe(llmOnSaved.fn);
  });

  it('advances to the models step once both halves are configured', async () => {
    render(<MantineProvider><PackGenWizardPage /></MantineProvider>);
    await waitFor(() => expect(screen.getByText('ProvidersPanel')).toBeInTheDocument());

    // What useLLMConfig does after a successful write: hand back the saved
    // project. The wizard re-reads it and moves on.
    (packGenApi.getProject as jest.Mock).mockResolvedValue({
      ...draftProject(),
      llm: { provider: 'bedrock', model: 'opus', config: {} },
      embedding: { provider: 'bedrock', model: 'titan', config: {} },
    });
    await act(async () => {
      llmOnSaved.fn?.({
        llm: { provider: 'bedrock', model: 'opus' },
        embedding: { provider: 'bedrock', model: 'titan' },
      });
    });

    await waitFor(() => expect(screen.getByText('LayerModelsPanel')).toBeInTheDocument());
  });
});
