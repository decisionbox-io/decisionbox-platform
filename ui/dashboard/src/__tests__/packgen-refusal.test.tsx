/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import PackGenWizardPage from '@/app/projects/[id]/generate/page';
import WarehousePackGenModal from '@/components/projects/WarehousePackGenModal';

// A refusal stores an actionable sentence in pack_gen_last_error, and both
// pack-generation failure surfaces render it verbatim. What they did NOT offer
// was any way to act on it: the wizard listed "pick a more capable LLM" as
// advice with nowhere to go, and the per-datasource modal showed the message
// alone. These cover the route to the LLM settings on both.
const REFUSAL = 'The model Claude Opus 5.5 (Bedrock) declined to generate this domain pack. '
  + "Choose a different model in the project's LLM settings and generate again.";

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'proj-1' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: true, loading: false }),
}));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/projects/ProvidersPanel', () => ({
  __esModule: true, default: () => <div>ProvidersPanel</div>,
}));
jest.mock('@/components/projects/WarehouseConfigPanel', () => ({
  __esModule: true, default: () => <div>WarehouseConfigPanel</div>,
}));
jest.mock('@/components/projects/FileIngestionPanel', () => ({
  __esModule: true, default: () => <div>FileIngestionPanel</div>,
}));
jest.mock('@/components/projects/KnowledgeSourcesPanel', () => ({
  __esModule: true, default: () => <div>KnowledgeSourcesPanelMarker</div>,
}));
jest.mock('@/components/projects/PackDraftReview', () => ({
  __esModule: true, default: () => <div>PackDraftReview</div>,
}));
jest.mock('@/components/SchemaIndexPanel', () => ({
  SchemaIndexPanel: () => <div>SchemaIndexPanel</div>,
}));
jest.mock('@/components/projects/LayerModelsPanel', () => ({
  LayerModelsPanel: () => <div>LayerModelsPanel</div>,
  DEFAULT_LAYER: 'default',
}));
jest.mock('@/components/projects/useLLMConfig', () => ({
  useLLMConfig: () => ({
    loading: false, error: null, saving: false, seeded: false, configured: true,
    providers: [], entryForms: [], setEntryForms: jest.fn(),
    layerModels: { default: { provider_id: 'default', model: 'opus' } },
    setLayerModels: jest.fn(), secrets: [], savedIds: ['default'],
    layersByProviderId: {}, validationError: null,
    // save() reports whether it WROTE: the wizard advances only on true, so
    // a stub resolving undefined would stall the walk below — which is the
    // bug the boolean exists to catch.
    save: jest.fn().mockResolvedValue(true),
    entries: [{ id: 'default', provider: 'bedrock' }],
  }),
}));
jest.mock('@/lib/ingestion-api', () => ({
  ingestionApi: { get: jest.fn().mockResolvedValue(null), capability: jest.fn().mockResolvedValue(false) },
}));
jest.mock('@/lib/sources-api', () => ({
  sourcesApi: { capability: jest.fn().mockResolvedValue(true) },
}));
jest.mock('@/lib/api', () => ({
  api: {
    listLLMProviders: jest.fn().mockResolvedValue([]),
    getAppConfig: jest.fn(),
    reindexSchema: jest.fn(),
    // The models step's Next persists before advancing, so these must resolve.
    updateProject: jest.fn().mockResolvedValue({}),
    setSecret: jest.fn().mockResolvedValue({}),
    deleteProject: jest.fn(),
    getSchemaIndexStatus: jest.fn().mockResolvedValue({ status: 'ready' }),
    getSchemaIndex: jest.fn().mockResolvedValue({ tables: [] }),
  },
}));
jest.mock('@/lib/packgen-api', () => {
  const actual = jest.requireActual('@/lib/packgen-api');
  return { ...actual, packGenApi: { ...actual.packGenApi, getProject: jest.fn(), generate: jest.fn() } };
});
jest.mock('@/lib/warehouses-api', () => {
  const actual = jest.requireActual('@/lib/warehouses-api');
  return { ...actual, warehousesApi: { list: jest.fn().mockResolvedValue([]) } };
});

import { api } from '@/lib/api';
import {
  packGenApi,
  PROJECT_STATE_PACK_GENERATION_PENDING,
  WAREHOUSE_PACK_GEN_PENDING,
} from '@/lib/packgen-api';

// A draft that has already failed once, configured far enough that the wizard's
// Next button is enabled on every step up to Generate.
function refusedProject() {
  return {
    id: 'proj-1',
    name: 'Acme',
    state: PROJECT_STATE_PACK_GENERATION_PENDING,
    generate_pack: { enabled: true, pack_name: 'Acme Pack', pack_slug: 'acme-pack' },
    pack_gen_last_error: REFUSAL,
    llm: { provider: 'bedrock', model: 'anthropic.claude-opus-5-5', config: {} },
    embedding: { provider: 'bedrock', model: 'titan', config: {} },
    warehouse: { provider: 'postgres', datasets: ['public'] },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (packGenApi.getProject as jest.Mock).mockResolvedValue(refusedProject());
});

function renderWizard() {
  return render(<MantineProvider><PackGenWizardPage /></MantineProvider>);
}

// Walk the footer Next button to the last step, whichever steps this mode has.
// On the models step Next routes through the per-layer save (it must persist the
// chosen model before advancing), so each click is flushed before the next.
async function goToGenerateStep() {
  await screen.findByText('Generate');
  for (let i = 0; i < 6; i++) {
    if (screen.queryByText('Ready to generate')) break;
    const next = screen.queryByRole('button', { name: 'Next' });
    if (!next) break;
    await waitFor(() => expect(next).toBeEnabled());
    await act(async () => { fireEvent.click(next); });
  }
  await waitFor(() => expect(screen.getByText('Ready to generate')).toBeInTheDocument());
}

describe('pack-gen wizard — a stored failure is actionable', () => {
  it('shows the stored message verbatim and offers a route to the LLM step', async () => {
    (api.getAppConfig as jest.Mock).mockResolvedValue({ ai_config_managed: false });
    renderWizard();
    await goToGenerateStep();

    expect(screen.getByText(REFUSAL)).toBeInTheDocument();

    const change = screen.getByRole('button', { name: /change the llm/i });
    fireEvent.click(change);
    // Back on the provider step: its panel is what renders there.
    await waitFor(() => expect(screen.getByText('ProvidersPanel')).toBeInTheDocument());
  });

  it('does not offer the LLM step in managed-inference mode, where there is none', async () => {
    (api.getAppConfig as jest.Mock).mockResolvedValue({ ai_config_managed: true });
    renderWizard();
    await goToGenerateStep();

    // The message still shows, and instead of a control that would jump
    // nowhere the user is told who can change the model.
    expect(screen.getByText(REFUSAL)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /change the llm/i })).not.toBeInTheDocument();
    expect(screen.getByText(/contact support to have a different model configured/i)).toBeInTheDocument();
  });
});

function renderModal() {
  return render(
    <MantineProvider>
      <WarehousePackGenModal
        opened
        onClose={() => {}}
        projectId="proj-1"
        warehouse={{ id: 'wh_b', provider: 'redshift', datasets: ['crm'] } as never}
        packState={{ state: WAREHOUSE_PACK_GEN_PENDING, last_error: REFUSAL }}
        schemaIndexStatus="ready"
        onChanged={() => {}}
      />
    </MantineProvider>,
  );
}

describe('per-datasource pack-gen modal — a stored failure is actionable', () => {
  beforeEach(() => {
    (api.getAppConfig as jest.Mock).mockResolvedValue({ ai_config_managed: false });
  });

  it('links to the project AI settings tab', async () => {
    renderModal();

    expect(await screen.findByText(REFUSAL)).toBeInTheDocument();
    const link = await screen.findByRole('link', { name: /open llm settings/i });
    // The settings page reads its active tab from the URL hash, so the deep
    // link has to carry #ai or it lands on General.
    expect(link).toHaveAttribute('href', '/projects/proj-1/settings#ai');
  });

  // In managed-inference mode the settings page drops its AI tab from
  // validTabs entirely, so #ai is ignored and the link would land on General
  // with nothing to do. Say who can change the model instead.
  it('offers no dead link in managed-inference mode', async () => {
    (api.getAppConfig as jest.Mock).mockResolvedValue({ ai_config_managed: true });
    renderModal();

    expect(await screen.findByText(REFUSAL)).toBeInTheDocument();
    expect(await screen.findByText(/contact support to have a different model configured/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /open llm settings/i })).not.toBeInTheDocument();
  });
});
