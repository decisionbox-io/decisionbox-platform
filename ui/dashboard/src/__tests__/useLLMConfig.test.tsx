/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useLLMConfig } from '@/components/projects/useLLMConfig';
import { connectionKeyFor } from '@/components/projects/LLMProvidersPanel';

// The save path writes two things that cannot be written atomically: the
// project configuration, and the per-entry credentials. Which goes first
// decides what a rejected save leaves behind, and whose failure counts as
// the save failing.

jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/lib/api', () => {
  const actual = jest.requireActual('@/lib/api');
  return {
    ...actual,
    api: {
      getProjectLLMConfig: jest.fn(),
      listLLMProviders: jest.fn().mockResolvedValue([]),
      listSecrets: jest.fn().mockResolvedValue([]),
      setSecret: jest.fn().mockResolvedValue({}),
      updateProject: jest.fn().mockResolvedValue({ id: 'p1' }),
    },
  };
});

import { notifications } from '@mantine/notifications';
import { api } from '@/lib/api';

const CONFIG = {
  seeded: false,
  configured: true,
  providers: [{ id: 'default', provider: 'bedrock', config: {} }],
  layer_models: { default: { provider_id: 'default', model: 'opus' } },
};

/** A loaded hook with a credential typed into the default entry. */
async function loadedWithTypedKey() {
  const hook = renderHook(() => useLLMConfig('p1'));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  act(() => {
    hook.result.current.setEntryForms(
      hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-new-key' })),
    );
  });
  return hook;
}

beforeEach(() => {
  jest.clearAllMocks();
  (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(CONFIG);
  (api.listLLMProviders as jest.Mock).mockResolvedValue([]);
  (api.listSecrets as jest.Mock).mockResolvedValue([]);
  (api.setSecret as jest.Mock).mockResolvedValue({});
  (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1' });
});

describe('useLLMConfig.save', () => {
  // A secret write is an unrecoverable upsert over the live value. Writing
  // it before the configuration is validated meant a REJECTED save left the
  // entry pointing at its old endpoint while holding the key the user typed
  // for the new one — so every call then sent that key to a third party.
  it('does not touch a live credential when the configuration is rejected', async () => {
    (api.updateProject as jest.Mock).mockRejectedValue(new Error('layer_models[default]: reasoning-class'));
    const hook = await loadedWithTypedKey();

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });

    expect(ok).toBe(false);
    expect(api.setSecret).not.toHaveBeenCalled();
  });

  it('writes the credential once the configuration is accepted', async () => {
    const hook = await loadedWithTypedKey();

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });

    expect(ok).toBe(true);
    expect(api.setSecret).toHaveBeenCalledWith('p1', expect.any(String), 'the-new-key');
    // And in that order, so a rejection can never reach the secret store.
    const updateAt = (api.updateProject as jest.Mock).mock.invocationCallOrder[0];
    const secretAt = (api.setSecret as jest.Mock).mock.invocationCallOrder[0];
    expect(updateAt).toBeLessThan(secretAt);
  });

  // Listing secrets needs admin; editing the configuration does not. A
  // member's valid save was reported as failed — and a wizard refused to
  // advance past it — because of a 403 on a refresh that only feeds a badge.
  it('still succeeds when the secret-metadata refresh is forbidden', async () => {
    (api.listSecrets as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });

    expect(ok).toBe(true);
    expect(api.updateProject).toHaveBeenCalled();
  });
});

// savedEntries is compared against the in-flight entries to decide whether a
// connection has been edited. The in-flight ones go through
// entryFormsFrom -> entriesFrom, which pre-selects a single-method
// provider's sole auth_method and writes it into the config — so comparing
// against the RAW stored entries marked every such connection as unsaved,
// and its model list never loaded.
describe('useLLMConfig.savedEntries', () => {
  it('is normalised the same way the edited entries are', async () => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue({
      seeded: false,
      configured: true,
      // Stored without an explicit auth_method, as a real OpenAI entry is.
      providers: [{ id: 'default', provider: 'openai', config: {} }],
      layer_models: { default: { provider_id: 'default', model: 'gpt-4o' } },
    });
    (api.listLLMProviders as jest.Mock).mockResolvedValue([
      { id: 'openai', name: 'OpenAI', description: '', config_fields: [], auth_methods: [{ id: 'api_key', name: 'API Key', fields: [] }] },
    ]);

    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));

    expect(hook.result.current.savedEntries).toEqual(hook.result.current.entries);
  });
});

// A model belongs to the provider it was picked from. Repointing an entry
// from one provider to another left every layer on it holding a model the
// new provider does not serve — and validation only checks that a model is
// non-empty, so the save went through and those layers called a model that
// does not exist.
describe('useLLMConfig — repointing an entry', () => {
  it('clears the models of the layers that use it', async () => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue({
      seeded: false,
      configured: true,
      providers: [
        { id: 'default', provider: 'openai', config: {} },
        { id: 'other', provider: 'bedrock', config: {} },
      ],
      layer_models: {
        default: { provider_id: 'default', model: 'gpt-4o' },
        analysis: { provider_id: 'other', model: 'opus' },
      },
    });

    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));

    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => (f.id === 'default' ? { ...f, provider: 'claude' } : f)),
      );
    });

    // The layer on the repointed entry loses its model; the other keeps it.
    expect(hook.result.current.layerModels.default.model).toBe('');
    expect(hook.result.current.layerModels.analysis.model).toBe('opus');
    // And the configuration cannot be saved until the user picks one.
    expect(hook.result.current.validationError).toMatch(/Pick a model/i);
  });

  it('leaves the models alone when only the label changes', async () => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue({
      seeded: false,
      configured: true,
      providers: [{ id: 'default', provider: 'openai', config: {} }],
      layer_models: { default: { provider_id: 'default', model: 'gpt-4o' } },
    });

    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));

    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, label: 'Renamed' })),
      );
    });
    expect(hook.result.current.layerModels.default.model).toBe('gpt-4o');
  });
});

// An endpoint serves its own model over its own wire, so the two settings
// are a contradiction — vertex-ai refuses to build at all when both are
// set. The single-column form deleted wire_override as the endpoint was
// typed; after the split (endpoint on the entry, override on the row)
// nothing did, so a Vertex project with a layer override saved cleanly and
// then failed to construct that layer on the next run.
describe('useLLMConfig.setEntryForms — entering endpoint mode', () => {
  const VERTEX = {
    seeded: false,
    configured: true,
    providers: [{ id: 'default', provider: 'vertex-ai', config: { project_id: 'p' } }],
    layer_models: {
      default: { provider_id: 'default', model: 'gemini-2.5-flash', config: { wire_override: 'google-native' } },
      ask: { provider_id: 'other', model: 'x', config: { wire_override: 'anthropic-messages' } },
    },
  };

  it('drops the wire override of every layer on the entry that gained one', async () => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(VERTEX);
    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));

    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'default' ? { ...f, config: { ...f.config, endpoint_id: '123456789' } } : f
      )));
    });

    expect(hook.result.current.layerModels.default.config?.wire_override).toBeUndefined();
    // A layer on ANOTHER entry is not in endpoint mode and keeps its own.
    expect(hook.result.current.layerModels.ask.config?.wire_override).toBe('anthropic-messages');
  });

  // The endpoint serves its own deployed model, and the OpenAI-compat wire
  // forwards the model id verbatim — so a leftover publisher id like
  // gemini-2.5-flash is sent to a serving container that has never heard of
  // it. The single-column form persisted an empty model in endpoint mode;
  // after the split nothing did. Validation already accepts a blank model
  // where an endpoint is set.
  it('clears the publisher model of every layer on the entry that gained one', async () => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(VERTEX);
    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));

    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'default' ? { ...f, config: { ...f.config, endpoint_id: '123456789' } } : f
      )));
    });

    expect(hook.result.current.layerModels.default.model).toBe('');
    // And a layer elsewhere keeps the model it was given.
    expect(hook.result.current.layerModels.ask.model).toBe('x');
  });

  it('leaves the overrides alone when the entry has no endpoint', async () => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(VERTEX);
    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));

    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'default' ? { ...f, config: { ...f.config, project_id: 'q' } } : f
      )));
    });

    expect(hook.result.current.layerModels.default.config?.wire_override).toBe('google-native');
  });
});

// The migration screen is the one screen every legacy project has to pass
// through, and it asks the user to pick a model per layer. A seeded entry
// is synthesised from project.llm / project.blurb_llm, which ARE persisted:
// the server resolves it through EffectiveProviders and reads its stored
// credential. Reporting nothing as saved made LayerModelsPanel treat every
// connection as unsaved — so no model list loaded for any layer — and sent
// the connection check in flight without the stored, write-only key. The
// only way through was to retype a credential, to browse the models the
// save then requires you to choose from.
describe('useLLMConfig — a seeded project has a saved baseline', () => {
  const SEEDED = {
    seeded: true,
    configured: false,
    providers: [
      { id: 'default', provider: 'bedrock', config: { region: 'us-east-1' } },
      { id: 'blurb', provider: 'openai', config: {} },
    ],
    layer_models: {
      default: { provider_id: 'default', model: 'opus' },
      table_descriptions: { provider_id: 'blurb', model: 'gpt-4.1-nano' },
    },
  };

  it('reports the seeded entries as saved and server-answerable', async () => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(SEEDED);
    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));

    expect(hook.result.current.seeded).toBe(true);
    expect(hook.result.current.savedIds).toEqual(['default', 'blurb']);
    // And the baseline is comparable to the in-flight forms, so an
    // untouched seeded connection does not read as edited.
    expect(hook.result.current.savedEntries.map((e) => e.id)).toEqual(['default', 'blurb']);
    expect(hook.result.current.savedEntries).toEqual(hook.result.current.entries);
  });
});

// entriesFrom strips model-scoped keys from an entry, because that is where
// they belong — but only the dashboard partitions them. An entry written
// through the API can carry a token limit or a wire override, and the
// backend merges an entry's config UNDER every row on it, so they are live.
// Loading such a project and saving anything dropped them: a silent loss of
// a budget, or of the override a custom deployment needs to dispatch at all.
describe('useLLMConfig — entry-level model settings survive the round trip', () => {
  const API_WRITTEN = {
    seeded: false,
    configured: true,
    providers: [
      {
        id: 'default',
        provider: 'vertex-ai',
        config: { project_id: 'p', wire_override: 'anthropic', max_output_tokens: '8192' },
      },
    ],
    layer_models: {
      default: { provider_id: 'default', model: 'claude-opus' },
      analysis: { provider_id: 'default', model: 'claude-opus', config: { max_output_tokens: '2048' } },
    },
  };

  it('moves them onto the rows that use the entry', async () => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(API_WRITTEN);
    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));

    // Both settings now live on the default row, where the control is.
    expect(hook.result.current.layerModels.default.config?.wire_override).toBe('anthropic');
    expect(hook.result.current.layerModels.default.config?.max_output_tokens).toBe('8192');
    // A row that sets the key already won the backend's merge, so it keeps
    // its own value rather than being overwritten by the entry's.
    expect(hook.result.current.layerModels.analysis.config?.max_output_tokens).toBe('2048');
    expect(hook.result.current.layerModels.analysis.config?.wire_override).toBe('anthropic');
    // And the entry the next save writes carries the connection half only.
    const [entry] = hook.result.current.entries;
    expect(entry.config?.project_id).toBe('p');
    expect(entry.config?.wire_override).toBeUndefined();
    expect(entry.config?.max_output_tokens).toBeUndefined();
  });

  it('leaves a project whose entries hold no model settings alone', async () => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(CONFIG);
    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.layerModels).toEqual(CONFIG.layer_models);
  });
});

// --- the two saves -----------------------------------------------------
//
// The dependency between the halves runs ONE WAY. Rows need entries: a row
// naming an entry the server does not have is a write the API refuses. Entries
// do not need rows — stampLLMConfigVersion puts the version back to 0 whenever
// there are none. So the Providers tab, which now holds the default pair too,
// saves a complete configuration; the per-layer tab saves rows alone.

/** A loaded hook over a given config response. */
async function loadedWith(cfg: Record<string, unknown>) {
  (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(cfg);
  const hook = renderHook(() => useLLMConfig('p1'));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return hook;
}

const CONFIGURED = {
  seeded: false,
  configured: true,
  revision: 7,
  providers: [{ id: 'default', provider: 'bedrock', config: {} }],
  layer_models: {
    default: { provider_id: 'default', model: 'opus' },
    exploration: { provider_id: 'default', model: 'haiku' },
  },
};

describe('useLLMConfig.saveModels', () => {
  it('writes layer_models alone, never a connection', async () => {
    const hook = await loadedWith(CONFIGURED);

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.saveModels(); });

    expect(ok).toBe(true);
    const body = (api.updateProject as jest.Mock).mock.calls[0][1];
    expect(body.layer_models).toBeDefined();
    // The half with the real dependency must never be the thing that
    // introduces a connection — and this write cannot repoint one either,
    // which is what the server's repoint guard refuses.
    expect(body).not.toHaveProperty('llm_providers');
    // No credential field on that tab, so nothing to write.
    expect(api.setSecret).not.toHaveBeenCalled();
  });

  it('carries the revision the page loaded', async () => {
    const hook = await loadedWith(CONFIGURED);
    await act(async () => { await hook.result.current.saveModels(); });
    expect((api.updateProject as jest.Mock).mock.calls[0][1].if_llm_config_revision).toBe(7);
  });

  // An override of a pair nobody has saved is an override of nothing, and
  // the API requires a default row.
  it('refuses before the request when no default pair is stored', async () => {
    const hook = await loadedWith({
      seeded: true,
      configured: false,
      revision: 0,
      providers: [{ id: 'default', provider: 'bedrock', config: {} }],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
      seeded_layer_models: true,
    });

    expect(hook.result.current.hasStoredDefaultModel).toBe(false);
    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.saveModels(); });
    expect(ok).toBe(false);
    expect(api.updateProject).not.toHaveBeenCalled();
  });

  it('reports a rejected write rather than resolving true', async () => {
    (api.updateProject as jest.Mock).mockRejectedValue(new Error('409 reload'));
    const hook = await loadedWith(CONFIGURED);
    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.saveModels(); });
    expect(ok).toBe(false);
  });
});

describe('useLLMConfig.save — the Providers tab writes a whole configuration', () => {
  it('sends both halves and the revision in one request', async () => {
    const hook = await loadedWith(CONFIGURED);
    await act(async () => { await hook.result.current.save(); });

    const body = (api.updateProject as jest.Mock).mock.calls[0][1];
    expect(body.llm_providers).toBeDefined();
    expect(body.layer_models).toBeDefined();
    expect(body.if_llm_config_revision).toBe(7);
  });

  // Invariant 2: materialiseEntrySettings moves an entry's model-scoped
  // settings onto the rows at load and entriesFrom strips them from the
  // entry, so the rows that received them must be written in the same
  // request. They always are, which is what makes the strip safe.
  it('never writes the connections without the rows that carry their settings', async () => {
    const hook = await loadedWith({
      seeded: false,
      configured: true,
      revision: 3,
      providers: [{
        id: 'default',
        provider: 'bedrock',
        config: { max_input_tokens: '8192', wire_override: 'openai-compat' },
      }],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
    });

    await act(async () => { await hook.result.current.save(); });
    const body = (api.updateProject as jest.Mock).mock.calls[0][1];
    expect(body.layer_models.default.config.max_input_tokens).toBe('8192');
    expect(body.layer_models.default.config.wire_override).toBe('openai-compat');
    expect(body.llm_providers[0].config).not.toHaveProperty('max_input_tokens');
    expect(body.llm_providers[0].config).not.toHaveProperty('wire_override');
  });
});

describe('useLLMConfig.validationTab', () => {
  // The reported bug: this message appeared beside a dead button on a tab
  // with no model on it, naming neither the tab nor the reason. The pair is
  // on that tab now, so the message asks for something in front of the user.
  it('puts the missing default model on the Providers tab', async () => {
    const hook = await loadedWith({
      seeded: false, configured: false, revision: 0,
      providers: [{ id: 'default', provider: 'bedrock', config: {} }],
      layer_models: {},
    });
    expect(hook.result.current.validationError).toMatch(/Pick a default model/);
    expect(hook.result.current.validationTab).toBe('providers');
  });

  it('puts a missing override model on the per-layer tab', async () => {
    const hook = await loadedWith({
      seeded: false, configured: true, revision: 1,
      providers: [{ id: 'default', provider: 'bedrock', config: {} }],
      layer_models: {
        default: { provider_id: 'default', model: 'opus' },
        exploration: { provider_id: 'default', model: '' },
      },
    });
    expect(hook.result.current.validationError).toMatch(/Pick a model for "exploration"/);
    expect(hook.result.current.validationTab).toBe('models');
  });

  it('puts a connection without a provider on the Providers tab', async () => {
    const hook = await loadedWith({
      seeded: false, configured: false, revision: 0,
      providers: [], layer_models: {},
    });
    expect(hook.result.current.validationTab).toBe('providers');
  });

  it('is null once the configuration is valid', async () => {
    const hook = await loadedWith(CONFIGURED);
    expect(hook.result.current.validationError).toBeNull();
    expect(hook.result.current.validationTab).toBeNull();
  });
});

describe('useLLMConfig — a seeded half is not a stored one', () => {
  // The seed is derived and unreviewed, so an override written against it
  // would be an override of something nobody chose.
  it('does not count a seeded default pair as stored', async () => {
    const hook = await loadedWith({
      seeded: true, configured: false, revision: 0,
      providers: [{ id: 'default', provider: 'bedrock', config: {} }],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
      seeded_providers: false,
      seeded_layer_models: true,
    });
    expect(hook.result.current.hasStoredDefaultModel).toBe(false);
  });

  it('counts a stored one', async () => {
    const hook = await loadedWith(CONFIGURED);
    expect(hook.result.current.hasStoredDefaultModel).toBe(true);
  });

  // The Providers tab's save is what stores the pair, so the per-layer tab
  // becomes usable without a reload.
  it('becomes stored once the Providers tab saves', async () => {
    const hook = await loadedWith({
      seeded: true, configured: false, revision: 0,
      providers: [{ id: 'default', provider: 'bedrock', config: {} }],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
      seeded_layer_models: true,
    });
    expect(hook.result.current.hasStoredDefaultModel).toBe(false);
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.hasStoredDefaultModel).toBe(true);
  });
});

describe('useLLMConfig — the revision moves with each write', () => {
  it('takes the revision the server reports back', async () => {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1', llm_config_revision: 9 });
    const hook = await loadedWith(CONFIGURED);
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.configRevision).toBe(9);

    await act(async () => { await hook.result.current.saveModels(); });
    expect((api.updateProject as jest.Mock).mock.calls[1][1].if_llm_config_revision).toBe(9);
  });

  // Never an increment of our own. A save that changes nothing does not move
  // the server's revision, so guessing "it must be one more now" sent a pin
  // the server had never issued, and the next edit came back a false 409 —
  // telling the user to reload a page that was not stale. Every project
  // written before the field existed is at 0, so this is the common case,
  // not a corner.
  it('keeps the revision it had when the response does not report one', async () => {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1' });
    const hook = await loadedWith(CONFIGURED);
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.configRevision).toBe(7);

    // And the next save sends that same revision, not an invented one.
    await act(async () => { await hook.result.current.saveModels(); });
    expect((api.updateProject as jest.Mock).mock.calls[1][1].if_llm_config_revision).toBe(7);
  });

  it('takes an explicit zero as the answer it is', async () => {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1', llm_config_revision: 0 });
    const hook = await loadedWith(CONFIGURED);
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.configRevision).toBe(0);
  });
});


// --- review round 1 ---------------------------------------------------

describe('useLLMConfig — a failed credential write does not strand the next save', () => {
  // The configuration has already landed and the server's revision has
  // already moved. Leaving the recorded revision until after the secret
  // writes meant a failed credential write — the one failure this screen
  // exists to recover from — left the form holding a revision the server had
  // passed, so pressing Save again got a 409 telling the user to reload, and
  // the reload threw the credential away.
  it('records the revision the configuration write earned', async () => {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1', llm_config_revision: 8 });
    (api.setSecret as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-key' })),
      );
    });

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });
    expect(ok).toBe(false);
    expect(hook.result.current.configRevision).toBe(8);

    // So the retry is a retry, not a conflict.
    (api.setSecret as jest.Mock).mockResolvedValue({});
    await act(async () => { ok = await hook.result.current.save(); });
    expect(ok).toBe(true);
    expect((api.updateProject as jest.Mock).mock.calls[1][1].if_llm_config_revision).toBe(8);
  });
});

describe('useLLMConfig.saveModels — rows are judged against the STORED connections', () => {
  /** A configured project whose default connection has been repointed in the form. */
  async function withRepointedConnection() {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'default' ? { ...f, provider: 'ollama', config: { base_url: 'http://x' } } : f
      )));
    });
    // The repoint clears the rows' models, so re-choose one for the new
    // connection — which is what makes this reachable at all.
    act(() => {
      hook.result.current.setLayerModels({
        ...hook.result.current.layerModels,
        default: { provider_id: 'default', model: 'llama3.1:8b' },
        exploration: { provider_id: 'default', model: 'llama3.1:8b' },
      });
    });
    return hook;
  }

  // Without this the server accepts an Ollama model id against the stored
  // Bedrock connection, and every layer inheriting the default asks Bedrock
  // for a model it does not serve — the same defect the server's repoint
  // guard refuses from the other direction, which it cannot see here because
  // no connection is sent.
  it('refuses while a connection in the form is not the stored one', async () => {
    const hook = await withRepointedConnection();
    expect(hook.result.current.modelsTabBlocked).toBe(true);
    expect(hook.result.current.validationError).toBeNull();

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.saveModels(); });
    expect(ok).toBe(false);
    expect(api.updateProject).not.toHaveBeenCalled();
  });

  it('allows it once the connections match what is stored', async () => {
    const hook = await loadedWith(CONFIGURED);
    expect(hook.result.current.modelsTabBlocked).toBe(false);
    await act(async () => { await hook.result.current.saveModels(); });
    expect(api.updateProject).toHaveBeenCalled();
  });

  // The whole-configuration save is the way through, and it is not blocked.
  it('leaves the Providers tab able to save the repoint and its models', async () => {
    const hook = await withRepointedConnection();
    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });
    expect(ok).toBe(true);
    const body = (api.updateProject as jest.Mock).mock.calls[0][1];
    expect(body.llm_providers[0].provider).toBe('ollama');
    expect(body.layer_models.default.model).toBe('llama3.1:8b');
  });

  // An added connection is an edit too: a row could name it, and the server
  // does not have it yet.
  it('refuses while an entry has been added but not saved', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms([
        ...hook.result.current.entryForms,
        { id: 'cheap', label: 'Cheap', provider: 'ollama', authMethod: '', config: {}, apiKey: '', isNew: true },
      ]);
    });
    expect(hook.result.current.modelsTabBlocked).toBe(true);
    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.saveModels(); });
    expect(ok).toBe(false);
  });
});

// --- review round 2 ---------------------------------------------------

describe('useLLMConfig.saveModels — the DEFAULT ROW is the other tab\'s too', () => {
  // It is edited on the Providers tab, and this save sends the whole map. So
  // an operator could change the default model and type a new key — without
  // touching a connection field — then save an override on the other tab,
  // putting the drafted default into service with the credential still
  // unwritten.
  it('refuses while the default row differs from the stored one', async () => {
    const hook = await loadedWith(CONFIGURED);
    expect(hook.result.current.modelsTabBlocked).toBe(false);

    act(() => {
      hook.result.current.setLayerModels({
        ...hook.result.current.layerModels,
        default: { provider_id: 'default', model: 'a-different-model' },
      });
    });
    expect(hook.result.current.providersTabDirty).toBe(true);

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.saveModels(); });
    expect(ok).toBe(false);
    expect(api.updateProject).not.toHaveBeenCalled();
  });

  it('allows an override edit that leaves the default row alone', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setLayerModels({
        ...hook.result.current.layerModels,
        exploration: { provider_id: 'default', model: 'another-override' },
      });
    });
    expect(hook.result.current.providersTabDirty).toBe(false);
    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.saveModels(); });
    expect(ok).toBe(true);
  });

  // An absent config and an empty one are the same row, and key order is not
  // a change — otherwise the tab would be blocked by a load.
  it('does not call an untouched row dirty', async () => {
    const hook = await loadedWith({
      ...CONFIGURED,
      layer_models: {
        default: { provider_id: 'default', model: 'opus', config: { prompt_cache: 'true', reasoning_enabled: 'false' } },
      },
    });
    expect(hook.result.current.providersTabDirty).toBe(false);
  });

  // The fields show an entry-level cap as the row's, but clearing one only
  // deletes a row key — the entry would keep supplying it and the value
  // would come back on reload. Only the combined save strips the entry.
  it('refuses while a stored entry still carries a model-scoped setting', async () => {
    const hook = await loadedWith({
      seeded: false,
      configured: true,
      revision: 2,
      providers: [{
        id: 'default',
        provider: 'bedrock',
        config: { max_input_tokens: '8192' },
      }],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
    });
    expect(hook.result.current.providersTabDirty).toBe(false);
    expect(hook.result.current.modelsTabBlocked).toBe(true);

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.saveModels(); });
    expect(ok).toBe(false);
  });

  // And the combined save clears that state, so the tab is usable afterwards
  // without a reload.
  it('is usable again once the combined save has stripped the entry', async () => {
    const hook = await loadedWith({
      seeded: false,
      configured: true,
      revision: 2,
      providers: [{ id: 'default', provider: 'bedrock', config: { max_input_tokens: '8192' } }],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
    });
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.modelsTabBlocked).toBe(false);
  });
});

// --- review round 6 ---------------------------------------------------

describe('useLLMConfig.save — a failed credential write leaves one story', () => {
  // Recording half of the saved state after the secret writes left the two
  // tabs disagreeing about the same project, and the form holding a revision
  // the server had already passed.
  it('records the whole configuration as stored, and says what failed', async () => {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1', llm_config_revision: 9 });
    (api.setSecret as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const hook = await loadedWith({
      seeded: true,
      configured: false,
      revision: 0,
      providers: [{ id: 'default', provider: 'bedrock', config: {} }],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
      seeded_providers: true,
      seeded_layer_models: true,
    });
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-key' })),
      );
    });

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });

    // The save reports failure, because the credential is not stored...
    expect(ok).toBe(false);
    // ...but the configuration IS, and every part of the hook agrees.
    expect(hook.result.current.configured).toBe(true);
    expect(hook.result.current.seeded).toBe(false);
    expect(hook.result.current.savedIds).toContain('default');
    expect(hook.result.current.hasStoredDefaultModel).toBe(true);
    expect(hook.result.current.configRevision).toBe(9);
    // ...and the credential's absence is its OWN fact, which is what holds
    // the per-layer tab back rather than a lie about the stored connection.
    expect(hook.result.current.credentialsPending).toContain('default');
    expect(hook.result.current.modelsTabBlocked).toBe(true);
    // And the typed key is kept, so pressing Save again is a retry.
    expect(hook.result.current.entryForms[0].apiKey).toBe('the-key');
  });

  it('clears the typed key only once the credential is stored', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-key' })),
      );
    });
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.entryForms[0].apiKey).toBe('');
  });
});

// --- review round 8 ---------------------------------------------------

describe('useLLMConfig.save — a connection is stored only once its key is', () => {
  /** A save that repoints the default connection AND rotates its key. */
  async function repointAndRotate(secretFails: boolean) {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1', llm_config_revision: 4 });
    (api.setSecret as jest.Mock).mockImplementation(
      () => (secretFails ? Promise.reject(new Error('403 forbidden')) : Promise.resolve({})),
    );
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'default'
          ? { ...f, provider: 'ollama', config: { base_url: 'http://new-host' }, apiKey: 'the-new-key' }
          : f
      )));
    });
    act(() => {
      hook.result.current.setLayerModels({
        default: { provider_id: 'default', model: 'llama3.1:8b' },
      });
    });
    await act(async () => { await hook.result.current.save(); });
    return hook;
  }

  // savedEntries says what the SERVER has, truthfully, even when the key did
  // not land — overloading it to mean "and its key is ready" came apart in
  // both directions. Readiness is its own fact, and it is what gates the
  // probe and the per-layer save.
  it('records the stored connection and marks the credential pending', async () => {
    const hook = await repointAndRotate(true);
    const stored = hook.result.current.savedEntries.find((e) => e.id === 'default');
    expect(stored?.provider).toBe('ollama');
    expect(hook.result.current.credentialsPending).toContain('default');
    // So no row is written against a connection the server cannot reach.
    expect(hook.result.current.modelsTabBlocked).toBe(true);
    // The configuration itself IS saved, and says so.
    expect(hook.result.current.configured).toBe(true);
    expect(hook.result.current.configRevision).toBe(4);
  });

  // And a key-only rotation that fails is caught too: the connection fields
  // match, so nothing about the entries says anything is wrong — only
  // readiness does.
  it('holds the per-layer tab after a failed key-only rotation', async () => {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1', llm_config_revision: 4 });
    (api.setSecret as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-new-key' })),
      );
    });
    await act(async () => { await hook.result.current.save(); });

    expect(hook.result.current.providersTabDirty).toBe(false);
    expect(hook.result.current.credentialsPending).toContain('default');
    expect(hook.result.current.modelsTabBlocked).toBe(true);
  });

  it('clears the pending credential once it lands', async () => {
    const hook = await repointAndRotate(false);
    const stored = hook.result.current.savedEntries.find((e) => e.id === 'default');
    expect(stored?.provider).toBe('ollama');
    expect(hook.result.current.credentialsPending).toHaveLength(0);
    expect(hook.result.current.modelsTabBlocked).toBe(false);
  });

  // A list discovered with the PREVIOUS credential is not an answer about
  // this connection any more, and its identity has not changed — so nothing
  // else would retire it, and Reload could fetch a correct list while the
  // stale discovery still won.
  it('retires a list discovered with the replaced credential', async () => {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1', llm_config_revision: 4 });
    const hook = await loadedWith(CONFIGURED);
    const key = Object.keys(hook.result.current.discoveredModels);
    expect(key).toHaveLength(0);

    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-new-key' })),
      );
    });
    const connectionKey = connectionKeyFor(hook.result.current.entries[0]);
    act(() => {
      hook.result.current.reportDiscoveredModels(connectionKey, [{ id: 'what-the-old-key-saw' } as never]);
    });
    expect(hook.result.current.discoveredModels[connectionKey]).toHaveLength(1);

    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.discoveredModels[connectionKey]).toBeUndefined();
  });
});

// --- review round 10 --------------------------------------------------

// Checking a replacement key against an unchanged connection leaves nothing
// else looking dirty — the connection matches, nothing is pending — while
// the pickers offer what that key could reach. A row saved from them names a
// model only the draft credential can access, and the server runs it with
// the stored one.
describe('useLLMConfig — a typed credential holds the per-layer tab', () => {
  it('blocks while a key is typed but not saved', async () => {
    const hook = await loadedWith(CONFIGURED);
    expect(hook.result.current.modelsTabBlocked).toBe(false);

    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-replacement' })),
      );
    });
    // Nothing about the connection or the rows has changed...
    expect(hook.result.current.providersTabDirty).toBe(false);
    // ...and yet the tab is held, because the pickers are now showing what
    // an unsaved key can reach.
    expect(hook.result.current.modelsTabBlocked).toBe(true);

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.saveModels(); });
    expect(ok).toBe(false);
  });

  it('releases it once the key is stored', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-replacement' })),
      );
    });
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.modelsTabBlocked).toBe(false);
  });
});

// --- review round 11 --------------------------------------------------

// discoveredModels is keyed by the CONNECTION, which deliberately excludes
// the credential — an entry keeps its identity when only its key changes. The
// consequence is that a list discovered with a draft key outlives the draft:
// clear the field and the per-layer tab unblocks while the pickers still
// offer what that key could reach.
describe('useLLMConfig — a discovery does not outlive its credential draft', () => {
  it('drops it when the typed key is cleared', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-draft' })),
      );
    });
    const key = connectionKeyFor(hook.result.current.entries[0]);
    act(() => {
      hook.result.current.reportDiscoveredModels(key, [{ id: 'only-the-draft-can-reach-this' } as never]);
    });
    expect(hook.result.current.discoveredModels[key]).toHaveLength(1);

    // Abandon the draft.
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: '' })),
      );
    });
    expect(hook.result.current.discoveredModels[key]).toBeUndefined();
    // And the tab is usable again, which is only safe because the list went.
    expect(hook.result.current.modelsTabBlocked).toBe(false);
  });

  it('drops it when the typed key is replaced with another', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'first-draft' })),
      );
    });
    const key = connectionKeyFor(hook.result.current.entries[0]);
    act(() => {
      hook.result.current.reportDiscoveredModels(key, [{ id: 'first' } as never]);
    });
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'second-draft' })),
      );
    });
    expect(hook.result.current.discoveredModels[key]).toBeUndefined();
  });
});

// --- review round 12 --------------------------------------------------

describe('useLLMConfig — a failed credential stays pending across later saves', () => {
  // Clearing the whole list on any save marked such an entry ready again,
  // and the server has its new host with its old key — so the probes and
  // tests that readiness gates came back on while the mismatch stood.
  it('keeps it pending when a later save writes no credential', async () => {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1', llm_config_revision: 2 });
    (api.setSecret as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'default'
          ? { ...f, provider: 'ollama', config: { base_url: 'http://new-host' }, apiKey: 'the-new-key' }
          : f
      )));
    });
    act(() => {
      hook.result.current.setLayerModels({ default: { provider_id: 'default', model: 'llama3.1:8b' } });
    });
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.credentialsPending).toContain('default');

    // Abandon the replacement and save again: nothing to write, so nothing
    // changes about the mismatch the server is holding.
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: '' })),
      );
    });
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.credentialsPending).toContain('default');
    expect(hook.result.current.liveModels.connectionReady('default')).toBe(false);
  });

  // One entry's failure is not another's.
  it('clears only the entries whose write landed', async () => {
    (api.updateProject as jest.Mock).mockResolvedValue({ id: 'p1', llm_config_revision: 2 });
    (api.setSecret as jest.Mock).mockImplementation((_p: string, key: string) => (
      key === 'llm-credentials' ? Promise.resolve({}) : Promise.reject(new Error('403'))
    ));
    const hook = await loadedWith({
      ...CONFIGURED,
      providers: [
        { id: 'default', provider: 'bedrock', config: {} },
        { id: 'cheap', provider: 'bedrock', config: {} },
      ],
    });
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-key' })),
      );
    });
    await act(async () => { await hook.result.current.save(); });

    expect(hook.result.current.credentialsPending).not.toContain('default');
    expect(hook.result.current.credentialsPending).toContain('cheap');
  });
});

// Dropping the cached list on a credential edit does not stop a request
// already on its way, and that one landed afterwards and put it back.
describe('useLLMConfig — a late answer from an abandoned draft is dropped', () => {
  it('ignores a discovery stamped with a superseded draft', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'first-draft' })),
      );
    });
    const startedAt = hook.result.current.credentialGeneration;
    const key = connectionKeyFor(hook.result.current.entries[0]);

    // The user abandons the draft while the check is still in flight.
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: '' })),
      );
    });
    // ...and it answers.
    act(() => {
      hook.result.current.reportDiscoveredModels(key, [{ id: 'only-the-draft' } as never], startedAt);
    });
    expect(hook.result.current.discoveredModels[key]).toBeUndefined();
  });

  it('accepts one stamped with the current draft', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-draft' })),
      );
    });
    const key = connectionKeyFor(hook.result.current.entries[0]);
    act(() => {
      hook.result.current.reportDiscoveredModels(
        key, [{ id: 'current' } as never], hook.result.current.credentialGeneration,
      );
    });
    expect(hook.result.current.discoveredModels[key]).toHaveLength(1);
  });
});

// --- review round 13 --------------------------------------------------

// One reconciliation of the form against what landed, so the four facts it
// settles cannot drift apart: which forms are saved, whose key is still
// missing, which lists are stale, and what to tell the user.
describe('useLLMConfig.save — the form is reconciled once, whatever happened', () => {
  // A connection saved without a credential — Ollama, or Bedrock on an IAM
  // role — never entered the "its key landed" set, so its form stayed isNew
  // and renaming it moved its id, orphaning the layers pointing at it.
  it('freezes the id of a connection saved with no credential', async () => {
    const hook = await loadedWith({
      seeded: false, configured: true, revision: 1,
      providers: [{ id: 'default', provider: 'bedrock', config: {} }],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
    });
    act(() => {
      hook.result.current.setEntryForms([
        ...hook.result.current.entryForms,
        { id: 'local', label: 'Local', provider: 'ollama', authMethod: '', config: {}, apiKey: '', isNew: true },
      ]);
    });
    await act(async () => { await hook.result.current.save(); });

    const added = hook.result.current.entryForms.find((f) => f.id === 'local');
    expect(added?.isNew).toBe(false);
    expect(api.setSecret).not.toHaveBeenCalled();
  });

  // Its id stayed in credentialsPending, which kept the per-layer tab
  // disabled until a reload and told the user to retry a credential they
  // could no longer enter.
  it('stops waiting on a credential for a provider that is gone', async () => {
    (api.setSecret as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const hook = await loadedWith({
      seeded: false, configured: true, revision: 1,
      providers: [
        { id: 'default', provider: 'bedrock', config: {} },
        { id: 'cheap', provider: 'bedrock', config: {} },
      ],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
    });
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'cheap' ? { ...f, apiKey: 'a-key' } : f
      )));
    });
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.credentialsPending).toContain('cheap');

    // Remove it and save again.
    (api.setSecret as jest.Mock).mockResolvedValue({});
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.filter((f) => f.id !== 'cheap'));
    });
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.credentialsPending).not.toContain('cheap');
    expect(hook.result.current.modelsTabBlocked).toBe(false);
  });

  // The rotation that landed must still retire its stale lists, even though
  // a different entry's write failed.
  it('retires the lists of the rotations that landed when another fails', async () => {
    (api.setSecret as jest.Mock).mockImplementation((_p: string, key: string) => (
      key === 'llm-credentials' ? Promise.resolve({}) : Promise.reject(new Error('403'))
    ));
    const hook = await loadedWith({
      seeded: false, configured: true, revision: 1,
      providers: [
        { id: 'default', provider: 'bedrock', config: {} },
        { id: 'cheap', provider: 'bedrock', config: {} },
      ],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
    });
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-key' })),
      );
    });
    const defaultKey = connectionKeyFor(hook.result.current.entries.find((e) => e.id === 'default')!);
    act(() => {
      hook.result.current.reportDiscoveredModels(
        defaultKey, [{ id: 'what-the-old-key-saw' } as never],
        hook.result.current.credentialGeneration,
      );
    });
    const generationBefore = hook.result.current.savedGeneration;

    await act(async () => { await hook.result.current.save(); });

    expect(hook.result.current.credentialsPending).not.toContain('default');
    expect(hook.result.current.credentialsPending).toContain('cheap');
    expect(hook.result.current.discoveredModels[defaultKey]).toBeUndefined();
    expect(hook.result.current.savedGeneration).toBeGreaterThan(generationBefore);
  });
});

// --- review round 14 --------------------------------------------------

describe('useLLMConfig — a credential draft invalidates the whole entry', () => {
  // A discovery is filed per CONNECTION, and one entry can have been checked
  // against several: endpoint A, then B, then back to A. Evicting only the
  // connection the form happens to show left the other list behind, filed
  // under a connection the new key has never been tried against.
  it('drops lists for every connection that entry was checked against', async () => {
    const hook = await loadedWith(CONFIGURED);
    const keyA = connectionKeyFor({ id: 'default', provider: 'bedrock', config: { region: 'us-east-1' } });
    const keyB = connectionKeyFor({ id: 'default', provider: 'bedrock', config: { region: 'eu-west-1' } });
    const otherEntry = connectionKeyFor({ id: 'cheap', provider: 'bedrock', config: {} });
    act(() => {
      hook.result.current.reportDiscoveredModels(keyA, [{ id: 'a' } as never]);
      hook.result.current.reportDiscoveredModels(keyB, [{ id: 'b' } as never]);
      hook.result.current.reportDiscoveredModels(otherEntry, [{ id: 'c' } as never]);
    });

    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'default' ? { ...f, apiKey: 'a-new-key' } : f
      )));
    });

    expect(hook.result.current.discoveredModels[keyA]).toBeUndefined();
    expect(hook.result.current.discoveredModels[keyB]).toBeUndefined();
    // Another entry's list is not this entry's business.
    expect(hook.result.current.discoveredModels[otherEntry]).toHaveLength(1);
  });
});

// The credential fields stay editable while a save is in flight, so an
// operator can have typed a NEWER key into a field whose earlier value
// landed — and that newer one was never submitted.
describe('useLLMConfig.save — a credential typed during the save is kept', () => {
  it('clears a field only when it still holds what was written', async () => {
    let release: (v: unknown) => void = () => {};
    (api.setSecret as jest.Mock).mockImplementation(() => new Promise((res) => { release = res; }));
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-submitted-key' })),
      );
    });

    let saving: Promise<boolean> | undefined;
    act(() => { saving = hook.result.current.save(); });
    // The operator types a different key while it is in flight.
    await waitFor(() => expect(api.setSecret).toHaveBeenCalled());
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-newer-key' })),
      );
    });
    await act(async () => { release({}); await saving; });

    expect(hook.result.current.entryForms[0].apiKey).toBe('a-newer-key');
  });

  // The same window, reached by an entry that submitted NOTHING. Clearing
  // was the default and the submitted value only an exception to it, so a
  // FIRST key typed into another connection while the save was in flight was
  // emptied along with the rest — a credential nothing had stored, gone with
  // no notification, because its entry was in the PUT.
  it('keeps a first key typed into an entry this save never submitted', async () => {
    let release: (v: unknown) => void = () => {};
    (api.setSecret as jest.Mock).mockImplementation(() => new Promise((res) => { release = res; }));
    const hook = await loadedWith({
      seeded: false,
      configured: true,
      revision: 7,
      providers: [
        { id: 'default', provider: 'bedrock', config: {} },
        { id: 'cheap', provider: 'bedrock', config: {} },
      ],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
    });
    const keyed = (id: string) => hook.result.current.entryForms.find((f) => f.id === id)!;

    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map(
        (f) => (f.id === 'default' ? { ...f, apiKey: 'the-submitted-key' } : f),
      ));
    });

    let saving: Promise<boolean> | undefined;
    act(() => { saving = hook.result.current.save(); });
    await waitFor(() => expect(api.setSecret).toHaveBeenCalledTimes(1));
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map(
        (f) => (f.id === 'cheap' ? { ...f, apiKey: 'typed-too-late' } : f),
      ));
    });
    await act(async () => { release({}); await saving; });

    // Kept: it was never written, so emptying the field would lose it.
    expect(keyed('cheap').apiKey).toBe('typed-too-late');
    // Cleared: that one landed, and the field still held it.
    expect(keyed('default').apiKey).toBe('');
    // The id is frozen either way — the PUT stored both connections, so
    // renaming either would now orphan what points at it.
    expect(keyed('cheap').isNew).toBe(false);
    expect(keyed('default').isNew).toBe(false);
  });
});

// --- review round 16 --------------------------------------------------

// What a save REPORTS has to be about the state it leaves, not about the
// requests it happened to make. The two come apart on a retry: an operator
// whose credential write failed, who then clears the field before pressing
// Save again, submits no secret write at all — and nothing failed.
describe('useLLMConfig.save — a retry that writes no credential is not a success', () => {
  it('reports the configuration saved and the credential not, and stays pending', async () => {
    (api.setSecret as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-key' })),
      );
    });
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.credentialsPending).toContain('default');

    // Give up on the key and save again.
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: '' })),
      );
    });
    (notifications.show as jest.Mock).mockClear();
    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });

    // The entry is still pending, so the per-layer tab is still blocked —
    // telling the user it saved left those two facts contradicting on the
    // same screen.
    expect(ok).toBe(false);
    expect(hook.result.current.credentialsPending).toContain('default');
    const shown = (notifications.show as jest.Mock).mock.calls.map(([arg]) => arg.title);
    expect(shown).toContain('Configuration saved, credential not');
    expect(shown).not.toContain('Saved');
  });
});

// A model list is an answer about a connection AND the credential it was
// reached with. A removal changes the credential — the server blanks a
// removed entry's — without any secret write of ours succeeding, so keying
// the invalidation on a landed rotation missed it entirely.
describe('useLLMConfig.save — removing a connection retires its model list', () => {
  it('drops the discovery and bumps the generation, with no credential written', async () => {
    const hook = await loadedWith({
      ...CONFIGURED,
      providers: [
        { id: 'default', provider: 'bedrock', config: {} },
        { id: 'cheap', provider: 'bedrock', config: { region: 'eu-west-1' } },
      ],
    });
    const cheap = hook.result.current.entries.find((e) => e.id === 'cheap')!;
    const key = connectionKeyFor(cheap);
    act(() => {
      hook.result.current.reportDiscoveredModels(key, [{ id: 'reachable-with-the-blanked-key' } as never]);
    });
    expect(hook.result.current.discoveredModels[key]).toHaveLength(1);
    const generationBefore = hook.result.current.savedGeneration;

    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.filter((f) => f.id !== 'cheap'),
      );
    });
    await act(async () => { await hook.result.current.save(); });

    expect(api.setSecret).not.toHaveBeenCalled();
    // Re-adding the same id and the same connection must rediscover, not
    // reuse what the destroyed credential could reach.
    expect(hook.result.current.discoveredModels[key]).toBeUndefined();
    expect(hook.result.current.savedGeneration).toBe(generationBefore + 1);
  });
});

// --- review round 17 --------------------------------------------------

// A draft is discarded by removing the card, not only by clearing the field,
// and the removal persists nothing — so no save was going to retire the list
// either. Recreating the same connection before saving then offered models
// only the discarded key could reach.
describe('useLLMConfig — a removed card discards its draft discovery', () => {
  it('retires the list when the card goes, before any save', async () => {
    const hook = await loadedWith({
      ...CONFIGURED,
      providers: [
        { id: 'default', provider: 'bedrock', config: {} },
        { id: 'cheap', provider: 'bedrock', config: { region: 'eu-west-1' } },
      ],
    });
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'cheap' ? { ...f, apiKey: 'an-unsaved-key' } : f
      )));
    });
    const key = connectionKeyFor(hook.result.current.entries.find((e) => e.id === 'cheap')!);
    act(() => {
      hook.result.current.reportDiscoveredModels(key, [{ id: 'only-that-key-reaches-this' } as never]);
    });
    expect(hook.result.current.discoveredModels[key]).toHaveLength(1);

    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.filter((f) => f.id !== 'cheap'),
      );
    });

    expect(hook.result.current.discoveredModels[key]).toBeUndefined();
  });
});

// "Waiting for a credential" has to be a state the user can leave. A failed
// access-key write followed by a switch to IAM Role left the entry pending
// for a credential the form no longer shows an input for — and a pending
// entry blocks the per-layer save, so there was no way out.
describe('useLLMConfig.save — a connection that needs no credential cannot stay pending', () => {
  const BEDROCK = [{
    id: 'bedrock',
    name: 'Bedrock',
    description: '',
    config_fields: [],
    auth_methods: [
      {
        id: 'access_key',
        name: 'Access key',
        description: '',
        fields: [{
          key: 'api_key', label: 'Secret key', type: 'credential', required: true,
          description: '', default: '', placeholder: '', options: [],
        }],
      },
      { id: 'iam_role', name: 'IAM Role', description: '', fields: [] },
    ],
  }];

  it('clears the pending flag once the saved auth method takes no key', async () => {
    (api.listLLMProviders as jest.Mock).mockResolvedValue(BEDROCK);
    (api.setSecret as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => ({
        ...f, authMethod: 'access_key', apiKey: 'a-secret-key',
      })));
    });
    await act(async () => { await hook.result.current.save(); });
    expect(hook.result.current.credentialsPending).toContain('default');

    // Switch to the method that takes no credential at all.
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => ({
        ...f, authMethod: 'iam_role', apiKey: '',
      })));
    });
    (api.setSecret as jest.Mock).mockClear();
    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });

    expect(api.setSecret).not.toHaveBeenCalled();
    expect(ok).toBe(true);
    expect(hook.result.current.credentialsPending).not.toContain('default');
    // And the per-layer tab is usable again, which is the point.
    expect(hook.result.current.liveModels.connectionReady('default')).toBe(true);
  });
});

// --- review round 18 --------------------------------------------------

// Dropping the LIST is not the same as dropping the CHOICE. A model picked
// from what a typed replacement key could reach survived the key being
// cleared, the per-layer Save came back enabled, and that model — which only
// the abandoned key could reach — could then be stored.
describe('useLLMConfig — abandoning a credential draft takes the choices made under it', () => {
  it('clears a model picked from the draft\'s list and keeps the stored one', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-replacement-key' })),
      );
    });
    const key = connectionKeyFor(hook.result.current.entries[0]);
    act(() => {
      hook.result.current.reportDiscoveredModels(key, [{ id: 'only-the-new-key-serves-this' } as never]);
    });
    // Picked from that list, on the per-layer tab.
    act(() => {
      hook.result.current.setLayerModels({
        ...hook.result.current.layerModels,
        exploration: { provider_id: 'default', model: 'only-the-new-key-serves-this' },
      });
    });

    // Give up on the key.
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: '' })),
      );
    });

    expect(hook.result.current.layerModels['exploration']?.model).toBe('');
    // The stored choice was reachable before any of this and is not the
    // credential edit's business.
    expect(hook.result.current.layerModels['default']?.model).toBe('opus');
  });

  // REPLACED, not only emptied. The list a model was picked from came from
  // the key as it was, and the next key need not serve what the last one
  // did — the list is already dropped on the same edit, so keeping the
  // choice was the inconsistent half.
  it('clears a choice when the key is replaced with another', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-first-key' })),
      );
    });
    act(() => {
      hook.result.current.setLayerModels({
        ...hook.result.current.layerModels,
        exploration: { provider_id: 'default', model: 'served-by-the-first-key' },
      });
    });
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-different-key' })),
      );
    });

    expect(hook.result.current.layerModels['exploration']?.model).toBe('');
    // Still never the stored pair, which no key of this edit's reached for.
    expect(hook.result.current.layerModels['default']?.model).toBe('opus');
  });
});

// One token for "the credential a list was fetched with", because there are
// two events and a request can only be stamped with what it is given. A
// check against the STORED connection, still in flight when its entry was
// removed and saved, was stamped with the draft generation — which a removal
// with no typed key does not move — so its late answer refilled the cache
// the save had just evicted, for a credential the server had cleared.
describe('useLLMConfig — a late answer does not survive a removal', () => {
  it('rejects it when the stored credential moved, not only the draft', async () => {
    const hook = await loadedWith({
      ...CONFIGURED,
      providers: [
        { id: 'default', provider: 'bedrock', config: {} },
        { id: 'cheap', provider: 'bedrock', config: { region: 'eu-west-1' } },
      ],
    });
    // A check against the stored connection: no typed key, so the draft
    // generation is not involved at all.
    const startedAt = hook.result.current.credentialGeneration;
    const key = connectionKeyFor(hook.result.current.entries.find((e) => e.id === 'cheap')!);

    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.filter((f) => f.id !== 'cheap'),
      );
    });
    await act(async () => { await hook.result.current.save(); });

    // The answer arrives now, from before the removal.
    act(() => {
      hook.result.current.reportDiscoveredModels(
        key, [{ id: 'reached-with-the-cleared-key' } as never], startedAt,
      );
    });

    expect(hook.result.current.discoveredModels[key]).toBeUndefined();
  });
});

// --- review round 19 --------------------------------------------------

// The seeded pair is the whole point of the pre-fill: someone reviews what
// the project is already running and confirms it. Judging "could this model
// have come from the discarded key" by whether it was STORED answered yes
// for every model on a legacy project, nothing being stored there — so
// typing a key and clearing it erased the pre-filled default and blocked
// Save on "Pick a default model", which is the dead end this page exists to
// remove.
describe('useLLMConfig — a credential draft does not take the pre-filled model with it', () => {
  const SEEDED = {
    seeded: true,
    seeded_providers: true,
    seeded_layer_models: true,
    configured: false,
    providers: [{ id: 'default', provider: 'bedrock', config: {} }],
    layer_models: { default: { provider_id: 'default', model: 'opus' } },
  };

  it('keeps a model nobody picked under the draft', async () => {
    const hook = await loadedWith(SEEDED);
    expect(hook.result.current.layerModels['default']?.model).toBe('opus');
    // Nothing is stored, so there is no stored value to compare against.
    expect(hook.result.current.savedLayerModels).toEqual({});

    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-key' })),
      );
    });
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: '' })),
      );
    });

    expect(hook.result.current.layerModels['default']?.model).toBe('opus');
    expect(hook.result.current.validationError).toBeFalsy();
  });

  // And one chosen BEFORE the key was typed is equally not the key's.
  it('keeps a model chosen before the key was typed', async () => {
    const hook = await loadedWith(SEEDED);
    act(() => {
      hook.result.current.setLayerModels({
        default: { provider_id: 'default', model: 'chosen-first' },
      });
    });
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-key' })),
      );
    });
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: '' })),
      );
    });

    expect(hook.result.current.layerModels['default']?.model).toBe('chosen-first');
  });
});

// The "credentials saved" badge is what tells a card it has a stored key to
// check with. Refreshing it only on the success path left a partial save
// contradicting itself: the entry whose write LANDED had its typed key
// cleared — correctly, it is stored — and no badge, so its Check connection
// was disabled over a credential that was saved.
describe('useLLMConfig.save — the credential badge is refreshed on a partial save', () => {
  it('reads the secret metadata back even when another entry failed', async () => {
    (api.setSecret as jest.Mock).mockImplementation((_p: string, key: string) => (
      key === 'llm-credentials' ? Promise.resolve({}) : Promise.reject(new Error('403'))
    ));
    // Nothing stored when the page loads; the badge can only come from a
    // refresh made after the write.
    (api.listSecrets as jest.Mock)
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ key: 'llm-credentials', masked: 'sk-***new', updated_at: '' }]);
    const hook = await loadedWith({
      ...CONFIGURED,
      providers: [
        { id: 'default', provider: 'bedrock', config: {} },
        { id: 'cheap', provider: 'bedrock', config: {} },
      ],
    });
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-key' })),
      );
    });

    expect(hook.result.current.secrets).toEqual([]);

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });

    // The save failed, and the badge for the half that landed is there.
    expect(ok).toBe(false);
    expect(hook.result.current.secrets.map((x) => x.key)).toContain('llm-credentials');
  });
});

// --- review round 21 --------------------------------------------------

// The Providers tab stays editable while a save is in flight, so a choice
// made meanwhile was never in the payload. Forgetting the draft provenance
// of every row left that newer choice untracked — and clearing the key
// afterwards then no longer took it with it, so a later save could store a
// model only the discarded key could reach.
describe('useLLMConfig.save — a choice made during the save keeps its provenance', () => {
  it('still clears it when the key it was picked under goes', async () => {
    let release: (v: unknown) => void = () => {};
    (api.updateProject as jest.Mock).mockImplementation(() => new Promise((res) => {
      release = () => res({ id: 'p1', llm_config_revision: 2 });
    }));
    const hook = await loadedWith(CONFIGURED);

    let saving: Promise<boolean> | undefined;
    act(() => { saving = hook.result.current.save(); });
    await waitFor(() => expect(api.updateProject).toHaveBeenCalled());

    // A replacement credential and a model picked under it, mid-save.
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'typed-mid-save' })),
      );
    });
    act(() => {
      hook.result.current.setLayerModels({
        ...hook.result.current.layerModels,
        exploration: { provider_id: 'default', model: 'only-the-mid-save-key-serves-this' },
      });
    });
    await act(async () => { release({}); await saving; });

    // The choice survives the save — it was never written.
    expect(hook.result.current.layerModels['exploration']?.model)
      .toBe('only-the-mid-save-key-serves-this');

    // And it is still known to have come from that key, so it goes with it.
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: '' })),
      );
    });
    expect(hook.result.current.layerModels['exploration']?.model).toBe('');
  });
});

// seeded_layer_models is new. A rolling deployment can put this dashboard in
// front of the previous API, which answers `seeded: true` with a derived
// default row and no per-half breakdown — and an absent field read as false
// called that row STORED, which is the reading that unblocks the per-layer
// save before anyone has confirmed the default.
describe('useLLMConfig — a seeded row from an API that does not say which half', () => {
  it('is still a seed, not a stored row', async () => {
    const hook = await loadedWith({
      seeded: true,
      configured: false,
      providers: [{ id: 'default', provider: 'bedrock', config: {} }],
      layer_models: { default: { provider_id: 'default', model: 'opus' } },
      // No seeded_providers, no seeded_layer_models: the older shape.
    });

    expect(hook.result.current.hasStoredDefaultModel).toBe(false);
    expect(hook.result.current.savedLayerModels).toEqual({});
    // Which is what withholds the per-layer save: an override of a pair
    // nobody has saved is an override of nothing.
    expect(await hook.result.current.saveModels()).toBe(false);
    expect(api.updateProject).not.toHaveBeenCalled();
  });
});

// --- review round 22 --------------------------------------------------

// onSaved is not a record of what the server holds — it is a consumer being
// told the save succeeded. Firing it from the reconciliation, which runs
// whatever happened, told a wizard to advance on a save that returned false;
// and the step it advanced past was the one holding the credential draft the
// retry needs.
describe('useLLMConfig.save — a consumer is told only about a save that succeeded', () => {
  it('withholds onSaved when a credential write fails', async () => {
    (api.setSecret as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const onSaved = jest.fn();
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(CONFIGURED);
    const hook = renderHook(() => useLLMConfig('p1', onSaved));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-key' })),
      );
    });

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });

    expect(ok).toBe(false);
    expect(onSaved).not.toHaveBeenCalled();
    // But the configuration IS recorded, which is what lets the retry be a
    // retry rather than a 409 and a reload.
    expect(hook.result.current.configured).toBe(true);
    expect(hook.result.current.credentialsPending).toContain('default');
  });

  it('calls it once the credentials are stored too', async () => {
    const onSaved = jest.fn();
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(CONFIGURED);
    const hook = renderHook(() => useLLMConfig('p1', onSaved));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-key' })),
      );
    });

    await act(async () => { await hook.result.current.save(); });

    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});

// A layer switched to another connection mid-save can land on the same model
// id. Comparing ids alone called that a settled write, so a choice made with
// a draft key lost its provenance and outlived the key.
describe('useLLMConfig.save — provenance survives a provider switch mid-save', () => {
  it('keeps it when the model id matches but the connection does not', async () => {
    let release: (v: unknown) => void = () => {};
    (api.updateProject as jest.Mock).mockImplementation(() => new Promise((res) => {
      release = () => res({ id: 'p1', llm_config_revision: 2 });
    }));
    const hook = await loadedWith({
      ...CONFIGURED,
      providers: [
        { id: 'default', provider: 'bedrock', config: {} },
        { id: 'cheap', provider: 'bedrock', config: { region: 'eu-west-1' } },
      ],
      layer_models: {
        default: { provider_id: 'default', model: 'opus' },
        exploration: { provider_id: 'default', model: 'shared-id' },
      },
    });

    let saving: Promise<boolean> | undefined;
    act(() => { saving = hook.result.current.save(); });
    await waitFor(() => expect(api.updateProject).toHaveBeenCalled());

    // Mid-save: a key typed on the OTHER connection, and the layer moved to
    // it — landing on a model with the same id the write carried.
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'cheap' ? { ...f, apiKey: 'typed-on-cheap' } : f
      )));
    });
    act(() => {
      hook.result.current.setLayerModels({
        ...hook.result.current.layerModels,
        exploration: { provider_id: 'cheap', model: 'shared-id' },
      });
    });
    await act(async () => { release({}); await saving; });

    // Discarding that key takes the choice made under it.
    act(() => {
      hook.result.current.setEntryForms(hook.result.current.entryForms.map((f) => (
        f.id === 'cheap' ? { ...f, apiKey: '' } : f
      )));
    });

    expect(hook.result.current.layerModels['exploration']?.model).toBe('');
  });
});

// --- review round 24 --------------------------------------------------

// A choice is settled when the ROW is stored and the credential it was
// picked under is too. The configuration write can land while the credential
// write fails — that is the whole failure this screen recovers from — and
// forgetting the provenance on the row alone left a model picked under a key
// the server has not got untracked. Replacing that key on the retry then no
// longer took the model with it, so the retry could store a model the new
// key cannot reach.
describe('useLLMConfig.save — a choice stays tied to its key until the key is stored', () => {
  it('keeps the provenance when the credential write fails', async () => {
    (api.setSecret as jest.Mock).mockRejectedValue(new Error('403 forbidden'));
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'the-unsaved-key' })),
      );
    });
    act(() => {
      hook.result.current.setLayerModels({
        ...hook.result.current.layerModels,
        exploration: { provider_id: 'default', model: 'only-the-unsaved-key-serves-this' },
      });
    });

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });
    expect(ok).toBe(false);
    expect(hook.result.current.credentialsPending).toContain('default');
    // The row IS stored, and the choice is still known to be that key's.
    expect(hook.result.current.layerModels['exploration']?.model)
      .toBe('only-the-unsaved-key-serves-this');

    // The retry replaces the key: the model picked under the old one goes.
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-different-key' })),
      );
    });
    expect(hook.result.current.layerModels['exploration']?.model).toBe('');
  });

  // And where the credential did land, the choice is settled and survives a
  // later edit of that field.
  it('forgets it once the credential is stored', async () => {
    const hook = await loadedWith(CONFIGURED);
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-key-that-lands' })),
      );
    });
    act(() => {
      hook.result.current.setLayerModels({
        ...hook.result.current.layerModels,
        exploration: { provider_id: 'default', model: 'reachable-and-stored' },
      });
    });
    await act(async () => { await hook.result.current.save(); });

    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, apiKey: 'a-later-rotation' })),
      );
    });
    expect(hook.result.current.layerModels['exploration']?.model).toBe('reachable-and-stored');
  });
});

// #581 — a project that has never been configured, which is every project
// arriving at this screen for the first time. GET llm/config answers with
// no providers at all when there is no legacy LLM to seed from, so the
// form holds nothing but the reserved slot entryFormsFrom supplies.
describe('useLLMConfig — a project with no provider entries', () => {
  const UNCONFIGURED = { seeded: true, configured: false, providers: [], layer_models: {} };

  beforeEach(() => {
    (api.getProjectLLMConfig as jest.Mock).mockResolvedValue(UNCONFIGURED);
  });

  async function loaded() {
    const hook = renderHook(() => useLLMConfig('p1'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    return hook;
  }

  it('starts with the reserved slot, so the default is a card to fill in', async () => {
    const hook = await loaded();
    expect(hook.result.current.entryForms).toEqual([
      expect.objectContaining({ id: 'default', provider: '', isNew: true }),
    ]);
  });

  // The slot is there and simply has no provider yet. "One provider must be
  // the default" sent that user looking for a control that marks an entry as
  // the default, and there is none — the default is a slot, not a pointer.
  it('asks for the default card to be filled in, not for a default to be chosen', async () => {
    const hook = await loaded();
    expect(hook.result.current.validationError)
      .toMatch(/Choose a provider for the default connection/i);
  });

  // The original wording is still the right one when the slot really is
  // gone, which a host driving setEntryForms itself can still produce.
  it('falls back to the original wording when there is no default slot at all', async () => {
    const hook = await loaded();
    act(() => { hook.result.current.setEntryForms([]); });
    expect(hook.result.current.validationError)
      .toMatch(/One provider must be the default/i);
  });

  // The issue, end to end: fill the default card in and the configuration
  // saves, carrying the reserved id. Before the fix the card's name field
  // moved that id on the first keystroke and nothing could move it back, so
  // this save was unreachable — the gate below never passed again.
  // On a provider that actually HAS a credential field: Ollama does not, so
  // the same assertion against it proved less than it looked.
  it('saves the filled-in slot as the reserved default entry', async () => {
    const hook = await loaded();
    act(() => {
      hook.result.current.setEntryForms(
        hook.result.current.entryForms.map((f) => ({ ...f, provider: 'openai', apiKey: 'a-key' })),
      );
    });
    act(() => {
      hook.result.current.setLayerModels({ default: { provider_id: 'default', model: 'gpt-4o' } });
    });

    expect(hook.result.current.validationError).toBeNull();
    // The id the Models tab resolves a discovered model list against, and
    // the id an older agent image reads llm-credentials for.
    expect(hook.result.current.entries).toEqual([
      { id: 'default', label: undefined, provider: 'openai', config: {} },
    ]);

    let ok: boolean | undefined;
    await act(async () => { ok = await hook.result.current.save(); });

    expect(ok).toBe(true);
    expect(api.updateProject).toHaveBeenCalledWith('p1', {
      llm_providers: [{ id: 'default', label: undefined, provider: 'openai', config: {} }],
      layer_models: { default: { provider_id: 'default', model: 'gpt-4o' } },
      // #604: every configuration save is conditional on the revision it
      // read. 0 is the revision of a project that has never been written,
      // and it is sent rather than omitted — "still zero" and "not told"
      // are different answers.
      if_llm_config_revision: 0,
    });
    // Under the legacy key, which is the whole reason the slot is reserved.
    expect(api.setSecret).toHaveBeenCalledWith('p1', 'llm-credentials', 'a-key');
  });
});
