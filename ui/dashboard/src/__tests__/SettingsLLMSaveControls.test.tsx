/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import SettingsPage from '@/app/projects/[id]/settings/page';

// Each save control is named for what it writes, and none is shown that
// cannot write the tab it sits on.
//
// The reported bug was two buttons both reading "Save LLM configuration",
// both calling the same combined save, both disabled by the same message —
// which on a fresh project was "Pick a default model", a fact about the
// OTHER tab. So the Providers tab's button could not write the Providers tab,
// nothing said why, and the credential typed beside the connection was
// discarded by every route off the page.

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'proj-1' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/projects/WarehouseConfigPanel', () => ({
  __esModule: true,
  default: () => <div>WarehouseConfigPanel</div>,
  TestConnectionButton: () => <button type="button">Test</button>,
}));
jest.mock('@/components/projects/ProvidersPanel', () => ({
  __esModule: true,
  default: () => <div>EmbeddingHalf</div>,
}));
// Markers, with the props under test exposed: this is a test about which
// controls the PAGE renders and what it hands the panels, not about how
// either panel draws itself.
jest.mock('@/components/projects/LLMProvidersPanel', () => ({
  LLMProvidersPanel: ({ defaultModel, live }: { defaultModel?: unknown; live?: unknown }) => (
    <div
      data-testid="providers-panel"
      data-has-default-model={defaultModel ? 'yes' : 'no'}
      data-has-live={live ? 'yes' : 'no'}
    >
      LLMProvidersPanelMarker
    </div>
  ),
}));
jest.mock('@/components/projects/LayerModelsPanel', () => ({
  LayerModelsPanel: ({ awaitingDefault, liveModels }: { awaitingDefault?: boolean; liveModels?: unknown }) => (
    <div
      data-testid="layers-panel"
      data-awaiting={awaitingDefault ? 'yes' : 'no'}
      data-has-live={liveModels ? 'yes' : 'no'}
    >
      LayerModelsPanelMarker
    </div>
  ),
  DEFAULT_LAYER: 'default',
}));

const llmConfig = {
  loading: false,
  error: null as string | null,
  saving: false,
  savingModels: false,
  seeded: false,
  configured: false,
  providers: [],
  entryForms: [],
  setEntryForms: jest.fn(),
  layerModels: {} as Record<string, unknown>,
  setLayerModels: jest.fn(),
  secrets: [],
  savedIds: [],
  savedEntries: [],
  savedGeneration: 0,
  discoveredModels: {},
  reportDiscoveredModels: jest.fn(),
  layersByProviderId: {},
  validationError: null as string | null,
  validationTab: null as 'providers' | 'models' | null,
  configRevision: 0,
  hasStoredDefaultModel: false,
  modelsTabBlocked: false,
  providersTabDirty: false,
  credentialsPending: [] as string[],
  liveModels: { marker: true },
  save: jest.fn().mockResolvedValue(true),
  saveModels: jest.fn().mockResolvedValue(true),
  entries: [],
};
jest.mock('@/components/projects/useLLMConfig', () => ({
  useLLMConfig: () => llmConfig,
}));

jest.mock('@/lib/api', () => {
  const actual = jest.requireActual('@/lib/api');
  return {
    ...actual,
    api: {
      getProject: jest.fn(),
      getAppConfig: jest.fn(),
      getProfileSchema: jest.fn(),
      getSchemaCacheInfo: jest.fn(),
      listSchemaEdits: jest.fn(),
      updateProject: jest.fn(),
      invalidateSchemaCache: jest.fn(),
      deleteProject: jest.fn(),
    },
  };
});

import { api } from '@/lib/api';

beforeEach(() => {
  jest.clearAllMocks();
  llmConfig.loading = false;
  llmConfig.error = null;
  llmConfig.validationError = null;
  llmConfig.validationTab = null;
  llmConfig.hasStoredDefaultModel = false;
  llmConfig.modelsTabBlocked = false;
  llmConfig.providersTabDirty = false;
  llmConfig.credentialsPending = [];
  llmConfig.saving = false;
  llmConfig.savingModels = false;
  llmConfig.save = jest.fn().mockResolvedValue(true);
  llmConfig.saveModels = jest.fn().mockResolvedValue(true);
  (api.getProject as jest.Mock).mockResolvedValue({
    id: 'proj-1', name: 'Acme', domain: 'gaming', category: 'match3',
    llm: { provider: 'bedrock', model: 'opus', config: {} },
    embedding: { provider: 'bedrock', model: 'titan', config: {} },
    warehouse: { provider: 'postgres', datasets: [] },
  });
  (api.getAppConfig as jest.Mock).mockResolvedValue({ ai_config_managed: false });
  (api.getProfileSchema as jest.Mock).mockResolvedValue(null);
  (api.getSchemaCacheInfo as jest.Mock).mockResolvedValue(null);
  (api.listSchemaEdits as jest.Mock).mockResolvedValue([]);
});

/**
 * Renders the page and opens one of the two LLM tabs.
 *
 * Opening it matters: Mantine keeps an inactive panel mounted but hidden, and
 * a hidden control is out of the accessibility tree — which is also the
 * honest thing to assert about, since a control the user cannot reach is not
 * offered.
 */
async function renderPage(tab: 'LLM Providers' | 'Per-layer models' = 'LLM Providers') {
  render(<MantineProvider><SettingsPage /></MantineProvider>);
  await waitFor(() => expect(screen.getByTestId('providers-panel')).toBeInTheDocument());
  await act(async () => {
    fireEvent.click(screen.getByRole('tab', { name: tab }));
  });
}

describe('settings — each save control writes the tab it sits on', () => {
  it('gives the Providers tab the default pair and the shared model list', async () => {
    await renderPage();
    const panel = screen.getByTestId('providers-panel');
    // Without these the tab cannot save itself: the pair is what makes its
    // write a complete, runnable configuration.
    expect(panel.getAttribute('data-has-default-model')).toBe('yes');
    expect(panel.getAttribute('data-has-live')).toBe('yes');
  });

  it('writes the whole configuration from the Providers tab', async () => {
    await renderPage();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save LLM configuration' }));
    });
    expect(llmConfig.save).toHaveBeenCalled();
    expect(llmConfig.saveModels).not.toHaveBeenCalled();
  });

  it('writes the rows alone from the per-layer tab', async () => {
    llmConfig.hasStoredDefaultModel = true;
    await renderPage('Per-layer models');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save per-layer models' }));
    });
    expect(llmConfig.saveModels).toHaveBeenCalled();
    expect(llmConfig.save).not.toHaveBeenCalled();
  });

  // An override of a pair nobody has saved is an override of nothing, and
  // the API requires a default row — so there is nothing this tab could
  // write, and no control is offered.
  it('offers no save on the per-layer tab until a default pair is stored', async () => {
    llmConfig.hasStoredDefaultModel = false;
    await renderPage('Per-layer models');
    expect(screen.queryByRole('button', { name: 'Save per-layer models' })).not.toBeInTheDocument();
    expect(screen.getByTestId('layers-panel').getAttribute('data-awaiting')).toBe('yes');
  });

  it('offers it once one is', async () => {
    llmConfig.hasStoredDefaultModel = true;
    await renderPage('Per-layer models');
    expect(screen.getByRole('button', { name: 'Save per-layer models' })).toBeInTheDocument();
    expect(screen.getByTestId('layers-panel').getAttribute('data-awaiting')).toBe('no');
  });

  it('shares one live-model instance between both tabs', async () => {
    llmConfig.hasStoredDefaultModel = true;
    await renderPage();
    expect(screen.getByTestId('providers-panel').getAttribute('data-has-live')).toBe('yes');
    expect(screen.getByTestId('layers-panel').getAttribute('data-has-live')).toBe('yes');
  });

  it('names the per-layer tab for what it holds', async () => {
    await renderPage();
    expect(screen.getByRole('tab', { name: 'Per-layer models' })).toBeInTheDocument();
  });
});

describe('settings — a blocked save says which tab and what is needed', () => {
  it('attributes a message about the other tab, with a way across', async () => {
    llmConfig.hasStoredDefaultModel = true;
    llmConfig.validationError = 'Pick a model for "exploration".';
    llmConfig.validationTab = 'models';
    await renderPage();

    // Read from the Providers tab, which is where the dead button was.
    expect(screen.getAllByText(/This is on the/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Go to Per-layer models' })).toBeInTheDocument();
  });

  it('does not misattribute a message about the tab being read', async () => {
    llmConfig.validationError = 'Pick a default model — it is what every layer without its own uses.';
    llmConfig.validationTab = 'providers';
    await renderPage();

    // The whole point of moving the pair: this asks for a field in front of
    // the user, so there is nowhere to send them.
    expect(screen.getByText(/Pick a default model/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Go to LLM Providers' })).not.toBeInTheDocument();
  });

  it('switches to the owning tab when offered the way across', async () => {
    llmConfig.hasStoredDefaultModel = true;
    llmConfig.validationError = 'Pick a model for "exploration".';
    llmConfig.validationTab = 'models';
    await renderPage();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Go to Per-layer models' }));
    });
    // The per-layer tab is the selected one now, so its save is reachable.
    expect(screen.getByRole('tab', { name: 'Per-layer models' }))
      .toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Save per-layer models' })).toBeInTheDocument();
  });
});

// A rule the server enforces and the client does not — the
// table-descriptions reasoning refusal is the known case — passes client
// validation and comes back a 400. It must not be able to strand anything:
// nothing on the Providers tab waits on the other one, so the save is there
// to press again once the model is changed.
describe('settings — a server-only refusal leaves the save reachable', () => {
  it('keeps the Providers save enabled when client validation passes', async () => {
    llmConfig.validationError = null;
    llmConfig.save = jest.fn().mockResolvedValue(false);
    await renderPage();

    const button = screen.getByRole('button', { name: 'Save LLM configuration' });
    expect(button).toBeEnabled();
    await act(async () => { fireEvent.click(button); });
    expect(llmConfig.save).toHaveBeenCalled();
    // Still there to press again, which is the whole difference from a
    // control that was disabled by something on another tab.
    expect(screen.getByRole('button', { name: 'Save LLM configuration' })).toBeEnabled();
  });
});

// A row written while the Providers tab holds an unsaved repoint would be
// judged against the connection the server still has, so it could name a
// model that connection does not serve. A silent refusal would read as a
// broken button, which is the bug this whole screen is about.
describe('settings — an unsaved connection blocks the per-layer save, and says so', () => {
  it('disables the save and names the tab to fix it on', async () => {
    llmConfig.hasStoredDefaultModel = true;
    llmConfig.modelsTabBlocked = true;
    llmConfig.providersTabDirty = true;
    await renderPage('Per-layer models');

    expect(screen.getByRole('button', { name: 'Save per-layer models' })).toBeDisabled();
    expect(screen.getByText(/unsaved changes to the connection or the default model/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to LLM Providers' })).toBeInTheDocument();
  });

  it('leaves it enabled when the connections match what is stored', async () => {
    llmConfig.hasStoredDefaultModel = true;
    llmConfig.modelsTabBlocked = false;
    await renderPage('Per-layer models');

    expect(screen.getByRole('button', { name: 'Save per-layer models' })).toBeEnabled();
    expect(screen.queryByText(/unsaved changes/)).not.toBeInTheDocument();
  });

  // The Providers tab is the way through, and it is not blocked by this.
  it('leaves the Providers save available', async () => {
    llmConfig.hasStoredDefaultModel = true;
    llmConfig.modelsTabBlocked = true;
    llmConfig.providersTabDirty = true;
    await renderPage('LLM Providers');
    expect(screen.getByRole('button', { name: 'Save LLM configuration' })).toBeEnabled();
  });
});

// A stored entry carrying a model-scoped setting is not "unsaved work", so it
// gets its own reason: the fields show that setting as the row's, and only
// the combined save can remove it from the entry.
describe('settings — an entry-level model setting names its own way out', () => {
  it('says which save can move it', async () => {
    llmConfig.hasStoredDefaultModel = true;
    llmConfig.modelsTabBlocked = true;
    llmConfig.providersTabDirty = false;
    await renderPage('Per-layer models');

    expect(screen.getByText(/only the whole-configuration save can move onto the layers/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save per-layer models' })).toBeDisabled();
  });
});

// Both tabs carry the same revision, so a second save sent before the first
// comes back would be refused against a revision its own pending save is
// about to move — and the message would tell the user to reload because of
// something they did a moment ago.
describe('settings — one LLM save at a time', () => {
  it('disables the Providers save while the per-layer one is in flight', async () => {
    llmConfig.hasStoredDefaultModel = true;
    llmConfig.savingModels = true;
    await renderPage('LLM Providers');
    expect(screen.getByRole('button', { name: 'Save LLM configuration' })).toBeDisabled();
    llmConfig.savingModels = false;
  });

  it('disables the per-layer save while the Providers one is in flight', async () => {
    llmConfig.hasStoredDefaultModel = true;
    llmConfig.saving = true;
    await renderPage('Per-layer models');
    expect(screen.getByRole('button', { name: 'Save per-layer models' })).toBeDisabled();
    llmConfig.saving = false;
  });
});

// The connection is saved and its key is not, so a layer row would be stored
// against something the server cannot reach. That is a different reason from
// unsaved form state, and it gets its own words.
describe('settings — a pending credential names itself', () => {
  it('says the key has not been stored and where to press Save', async () => {
    llmConfig.hasStoredDefaultModel = true;
    llmConfig.modelsTabBlocked = true;
    llmConfig.providersTabDirty = false;
    llmConfig.credentialsPending = ['default'];
    await renderPage('Per-layer models');

    expect(screen.getByText(/A credential has not been stored yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save per-layer models' })).toBeDisabled();
  });
});
