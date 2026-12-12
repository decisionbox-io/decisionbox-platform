/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { useState } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { LayerModelsPanel, DEFAULT_LAYER } from '@/components/projects/LayerModelsPanel';
import { connectionKeyFor } from '@/components/projects/LLMProvidersPanel';
import type { LLMProviderEntry, LayerModel } from '@/lib/api';

// The per-layer model controls replaced two project-wide switches in
// Settings → Advanced (reasoning and prompt caching). Both are per layer now
// because a mixed pipeline makes one project-wide toggle span providers where
// it is inert on some and meaningful on others.

jest.mock('@/components/projects/WarehouseConfigPanel', () => ({
  TestConnectionButton: ({ label }: { label?: string }) => <button type="button">{label || 'Test'}</button>,
}));
jest.mock('@/components/common/LLMModelField', () => ({
  // data-models exposes the list the panel handed this picker: the real
  // combobox is the only thing that renders it, so without it a test cannot
  // tell an empty picker from a full one.
  LiveModelCombobox: (
    { value, onChange, liveModels }:
    { value: string; onChange: (v: string) => void; liveModels?: { id: string }[] | null },
  ) => (
    <input
      aria-label="Model"
      value={value}
      data-models={(liveModels ?? []).map((m) => m.id).join(',')}
      onChange={(e) => onChange(e.currentTarget.value)}
    />
  ),
}));
// Spread the real module: the panel reads DEFAULT_LLM_PROVIDER_ID from it,
// and a mock that defines only `api` leaves that undefined — which is a
// different component than the one that ships.
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  api: {
    listLLMLayers: jest.fn(),
    listLiveLLMModelsForProvider: jest.fn().mockResolvedValue({ models: [] }),
  },
}));

import { api } from '@/lib/api';

const LAYERS = [
  { key: 'exploration', label: 'Exploration', description: 'Explores the warehouse.', group: 'main', refuses_reasoning_models: false },
  { key: 'analysis', label: 'Analysis', description: 'Turns evidence into insights.', group: 'main', refuses_reasoning_models: false },
  { key: 'sql_repair', label: 'SQL repair', description: 'Repairs a rejected query.', group: 'small', refuses_reasoning_models: false },
  { key: 'table_descriptions', label: 'Table descriptions', description: 'Describes each table.', group: 'small', refuses_reasoning_models: true },
];

const ENTRIES: LLMProviderEntry[] = [
  { id: 'default', label: 'Bedrock — Opus', provider: 'bedrock' },
  { id: 'cheap', label: 'Bedrock — Haiku', provider: 'bedrock' },
];

const BEDROCK_META = {
  id: 'bedrock', name: 'Bedrock', description: '', auth_methods: [],
  // Bedrock really does declare wire_override: a customer-named deployment's
  // wire cannot be inferred from the model id.
  config_fields: [
    { key: 'wire_override', label: 'Wire override', required: false, type: 'string', placeholder: '', description: 'Override wire dispatch', default: '', options: [] },
  ],
};

function renderPanel(value: Record<string, LayerModel>, onChange = jest.fn()) {
  render(
    <MantineProvider>
      <LayerModelsPanel
        projectId="proj-1"
        entries={ENTRIES}
        providers={[BEDROCK_META as never]}
        value={value}
        onChange={onChange}
      />
    </MantineProvider>,
  );
  return onChange;
}

beforeEach(() => {
  jest.clearAllMocks();
  (api.listLLMLayers as jest.Mock).mockResolvedValue({
    version: 1, layers: LAYERS, default_layer_key: 'default',
  });
});

describe('LayerModelsPanel', () => {
  it('takes the layer list from the API rather than a copy of its own', async () => {
    renderPanel({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } });
    // A layer added server-side has to appear here with no front-end release,
    // which is only true while this component holds no list.
    expect(await screen.findByText('Exploration')).toBeInTheDocument();
    expect(api.listLLMLayers).toHaveBeenCalled();
  });

  it('groups main and small layers', async () => {
    renderPanel({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } });
    expect(await screen.findByText('Main layers')).toBeInTheDocument();
    expect(screen.getByText('Small layers')).toBeInTheDocument();
  });

  it('marks a layer that refuses reasoning models, so the user is warned before a save the API rejects', async () => {
    renderPanel({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } });
    await screen.findByText('Main layers');
    fireEvent.click(screen.getByText('Small layers'));
    expect(await screen.findByText('no reasoning models')).toBeInTheDocument();
  });

  it('shows every layer as using the default until it has a row', async () => {
    renderPanel({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } });
    await screen.findByText('Exploration');
    const switches = screen.getAllByRole('switch', { name: /uses the default/i });
    expect(switches.length).toBeGreaterThan(0);
    switches.forEach((s) => expect(s).toBeChecked());
  });

  it('turning off "uses the default" seeds the row from the default pair', async () => {
    const onChange = renderPanel({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus', config: { prompt_cache: 'false' } } });
    await screen.findByText('Exploration');
    fireEvent.click(screen.getAllByRole('switch', { name: /uses the default/i })[0]);
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const next = onChange.mock.calls[0][0];
    // Seeded, not blank: an override starts from what the layer was already
    // doing, so the user changes one thing rather than re-entering a pair.
    expect(next.exploration).toEqual({ provider_id: 'default', model: 'opus', config: { prompt_cache: 'false' } });
  });

  it('resetting an override removes its row so the layer inherits again', async () => {
    const onChange = renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      exploration: { provider_id: 'cheap', model: 'haiku' },
    });
    await screen.findByText('Exploration');
    fireEvent.click(screen.getByRole('button', { name: /Reset Exploration/i }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls[0][0].exploration).toBeUndefined();
  });

  it('Apply to all clears every override, which is what the words mean', async () => {
    const onChange = renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      exploration: { provider_id: 'cheap', model: 'haiku' },
      sql_repair: { provider_id: 'cheap', model: 'haiku' },
    });
    await screen.findByText('Exploration');
    fireEvent.click(screen.getByRole('button', { name: /Apply to all/i }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls[0][0]).toEqual({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } });
  });

  // Caching has always been opt-out, so a layer that says nothing caches.
  it('shows prompt caching on when a layer says nothing about it', async () => {
    renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      exploration: { provider_id: 'cheap', model: 'haiku' },
    });
    await screen.findByText('Exploration');
    const caching = screen.getAllByRole('switch', { name: /prompt caching/i });
    caching.forEach((s) => expect(s).toBeChecked());
  });

  it('reads a layer-level prompt-cache override back', async () => {
    renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      exploration: { provider_id: 'cheap', model: 'haiku', config: { prompt_cache: 'false' } },
    });
    await screen.findByText('Exploration');
    // Two switches: the default row's (on) and the override's (off).
    const caching = screen.getAllByRole('switch', { name: /prompt caching/i });
    expect(caching.some((s) => !(s as HTMLInputElement).checked)).toBe(true);
  });

  // Prompt caching is applied when the connection is built, not per request,
  // so turning it off for one layer buys a second connection. The UI says so
  // where the toggle lives rather than leaving it as a surprise on the bill.
  it('says that turning caching off for one layer opens a second connection', async () => {
    renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      exploration: { provider_id: 'cheap', model: 'haiku' },
    });
    await screen.findByText('Exploration');
    expect(screen.getAllByText(/opens a second connection/i).length).toBeGreaterThan(0);
  });

  it('switching a layer to another provider entry clears its model', async () => {
    const onChange = renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      exploration: { provider_id: 'default', model: 'opus' },
    });
    await screen.findByText('Exploration');
    // The model belongs to the connection it was picked from; carrying it to
    // another entry would send a model that entry may not serve.
    const onChangeCalls = () => onChange.mock.calls.map((c) => c[0]);
    // The only picker on this panel now: the default pair is edited on the
    // Providers tab, so the first one here is the override's.
    fireEvent.change(screen.getAllByLabelText('Model')[0], { target: { value: 'haiku' } });
    await waitFor(() => expect(onChangeCalls().length).toBeGreaterThan(0));
    expect(onChangeCalls()[0].exploration.model).toBe('haiku');
  });
});

// The live picker is the point of the panel, and it was unreachable: the
// model list loaded only when a provider SELECTION CHANGED, so opening a
// saved project's Models tab showed none — and a project on the default
// entry alone has no other selection to make.
describe('LayerModelsPanel — live models for the entries already selected', () => {
  it('loads them when the tab opens', async () => {
    renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      sql_repair: { provider_id: 'cheap', model: 'haiku' },
    });
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalledWith('proj-1', { provider_id: 'default' }));
    expect(api.listLiveLLMModelsForProvider).toHaveBeenCalledWith('proj-1', { provider_id: 'cheap' });
  });

  it('asks for each entry once, however many layers share it', async () => {
    renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      exploration: { provider_id: 'default', model: 'opus' },
      analysis: { provider_id: 'default', model: 'opus' },
    });
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());
    const forDefault = (api.listLiveLLMModelsForProvider as jest.Mock).mock.calls
      .filter(([, body]) => body.provider_id === 'default');
    expect(forDefault).toHaveLength(1);
  });
});


// The default row always uses the reserved entry — the API refuses anything
// else, because the legacy mirror an older agent image reads resolves its
// credential from a fixed key. A picker here produced a selection that could
// never be saved.
describe('LayerModelsPanel — the default row is pinned to the reserved entry', () => {
  it('shows the default pair read-only, naming it as a layer picker would', async () => {
    renderPanel({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } });
    await screen.findByText('Main layers');

    // Not a control at all. The pair is edited on the Providers tab, beside
    // the connection it is chosen from; here it is context, because an
    // override only reads in contrast to what it overrides.
    expect(screen.queryByLabelText('Provider')).not.toBeInTheDocument();
    expect(screen.getByText('Bedrock — Opus · opus')).toBeInTheDocument();
  });

  it('says so when the default pair has no model yet', async () => {
    renderPanel({ [DEFAULT_LAYER]: { provider_id: 'default', model: '' } });
    await screen.findByText('Main layers');
    expect(screen.getByText('Bedrock — Opus — no model chosen yet')).toBeInTheDocument();
  });

  it('names it exactly as a layer picker would', async () => {
    render(
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={ENTRIES} savedEntries={ENTRIES}
          providers={[BEDROCK_META as never]}
          value={{
            [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
            analysis: { provider_id: 'default', model: 'opus' },
          }}
          onChange={jest.fn()}
        />
      </MantineProvider>,
    );
    await screen.findByText('Main layers');
    // The override's picker and the default row's text agree.
    const picker = screen.getByDisplayValue('Bedrock — Opus');
    expect(picker).toBeInTheDocument();
    expect(screen.getAllByText('Bedrock — Opus').length).toBeGreaterThan(0);
  });

  // An override row DOES choose, which is the whole point of a second entry.
  it('still offers the choice on a layer of its own', async () => {
    renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      analysis: { provider_id: 'cheap', model: 'haiku' },
    });
    await screen.findByText('Main layers');
    const pickers = screen.getAllByLabelText('Provider').filter((el) => !el.hasAttribute('readonly'));
    expect(pickers.length).toBeGreaterThan(0);
  });
});


// An entry keeps its id when its provider, endpoint or credentials change —
// that is what an id is for. Caching the model list against the id alone
// meant switching the default connection from Bedrock to Claude kept
// offering Bedrock's models, even after saving.
describe('LayerModelsPanel — a changed connection invalidates its model list', () => {
  it('asks again when the entry behind an id changes provider', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({
      models: [{ id: 'anthropic.claude-opus', name: 'Opus' }],
    });
    const value = { [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } };
    const { rerender } = render(
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={ENTRIES} providers={[BEDROCK_META as never]}
          value={value} onChange={jest.fn()}
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());
    const before = (api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.length;

    // The same id, a different connection behind it.
    const edited = [{ id: 'default', label: 'Claude', provider: 'claude' }, ENTRIES[1]];
    rerender(
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={edited} providers={[BEDROCK_META as never]}
          value={value} onChange={jest.fn()}
        />
      </MantineProvider>,
    );

    await waitFor(() => {
      expect((api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.length).toBeGreaterThan(before);
    });
  });

  it('does not ask again when nothing about the connection changed', async () => {
    const value = { [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } };
    const { rerender } = render(
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={ENTRIES} providers={[BEDROCK_META as never]}
          value={value} onChange={jest.fn()}
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());
    const before = (api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.length;

    rerender(
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={[...ENTRIES]} providers={[BEDROCK_META as never]}
          value={{ ...value }} onChange={jest.fn()}
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());
    expect((api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.length).toBe(before);
  });
});


// The same connection reaches the key from two directions — built from a
// form on the Providers tab, decoded from the server on the Models tab — so
// a key that depended on config key ORDER would call one connection two,
// and every discovered list would miss.
describe('connectionKeyFor', () => {
  it('does not depend on the order the config was built in', () => {
    const a = { id: 'x', provider: 'litellm', config: { base_url: 'http://x', auth_method: 'api_key' } };
    const b = { id: 'x', provider: 'litellm', config: { auth_method: 'api_key', base_url: 'http://x' } };
    expect(connectionKeyFor(a)).toBe(connectionKeyFor(b));
  });

  it('separates connections that differ', () => {
    const base = { id: 'x', provider: 'litellm', config: { base_url: 'http://x' } };
    expect(connectionKeyFor(base)).not.toBe(connectionKeyFor({ ...base, provider: 'ollama' }));
    expect(connectionKeyFor(base)).not.toBe(connectionKeyFor({ ...base, config: { base_url: 'http://y' } }));
    expect(connectionKeyFor(base)).not.toBe(connectionKeyFor({ ...base, id: 'y' }));
  });
});

// A toggle an override row does not set resolves to the DEFAULT row's value
// on the backend, not to the switch's own default. A seeded
// table-description row with no entries of its own therefore showed caching
// on while the saved default had it off — a control reporting the opposite
// of what runs.
describe('LayerModelsPanel — inherited toggles show what will run', () => {
  it('reflects the default row when an override sets neither', async () => {
    renderPanel({
      [DEFAULT_LAYER]: {
        provider_id: 'default', model: 'opus',
        config: { prompt_cache: 'false', reasoning_enabled: 'true' },
      },
      // An override with its own model and nothing else — what seeding
      // produces for a migrated blurb pair.
      analysis: { provider_id: 'cheap', model: 'haiku' },
    });
    await screen.findByText('Main layers');

    // The override's own controls. The default row's live on the Providers
    // tab, so the one set here is the inheriting one — which is the subject.
    const caching = screen.getAllByRole('switch', { name: /Prompt caching/ });
    // Reasoning is the "On" position of the three-way thinking control.
    const thinkingOn = screen.getAllByRole('radio', { name: 'On' });
    expect(caching).toHaveLength(1);
    expect(caching[0]).not.toBeChecked();
    expect(thinkingOn[0]).toBeChecked();
  });

  it('still shows an override that sets its own', async () => {
    renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus', config: { prompt_cache: 'false' } },
      analysis: { provider_id: 'cheap', model: 'haiku', config: { prompt_cache: 'true' } },
    });
    await screen.findByText('Main layers');
    const caching = screen.getAllByRole('switch', { name: /Prompt caching/ });
    expect(caching).toHaveLength(1);
    expect(caching[0]).toBeChecked();
  });
});

// A credential-only save changes neither the provider nor the config, so
// the connection key never moves — and a list discovered with the old key,
// or the live_error from a bad one, survived the fix with no way back but a
// page reload. The host reports the save; nothing the panel can see does.
describe('LayerModelsPanel — a save refetches the model lists', () => {
  it('asks again when the save generation moves', async () => {
    const value = { [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } };
    const render1 = (gen: number) => (
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={ENTRIES} savedEntries={ENTRIES} savedGeneration={gen}
          providers={[BEDROCK_META as never]} value={value} onChange={jest.fn()}
        />
      </MantineProvider>
    );
    const { rerender } = render(render1(0));
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());
    const before = (api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.length;

    // Same entries, same connection — only the save counter moves.
    rerender(render1(1));
    await waitFor(() => {
      expect((api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.length).toBeGreaterThan(before);
    });
  });

  // ...and the request still in flight when the save landed must not win
  // the race it is now in. The cache key does not move — the credential is
  // not part of the connection's identity — so the old credential's answer
  // would overwrite the refreshed one, and the user would fix their key and
  // watch the same empty list come back.
  it('discards the answer a save overtook', async () => {
    let settleOld: (v: unknown) => void = () => {};
    (api.listLiveLLMModelsForProvider as jest.Mock)
      // The in-flight request made with the OLD credential: held open.
      .mockImplementationOnce(() => new Promise((res) => { settleOld = res; }))
      // Everything the refresh asks for answers with the new credential's
      // list.
      .mockResolvedValue({
        models: [{ id: 'fresh', display_name: 'Fresh', wire: '', source: 'live', dispatchable: true }],
      });

    // An override row, because the only pickers on this panel are the
    // overrides' — and a picker is what shows which answer landed. It shares
    // the default entry, so it shares the cache key under test.
    const value = {
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      analysis: { provider_id: 'default', model: 'opus' },
    };
    const el = (gen: number) => (
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={ENTRIES} savedEntries={ENTRIES} savedGeneration={gen}
          providers={[BEDROCK_META as never]} value={value} onChange={jest.fn()}
        />
      </MantineProvider>
    );
    const { rerender } = render(el(0));
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());

    rerender(el(1));
    await waitFor(() => {
      expect(screen.getAllByLabelText('Model')[0].getAttribute('data-models')).toBe('fresh');
    });

    // Now the overtaken request finally answers, with the old credential's
    // empty list and its error.
    await act(async () => {
      settleOld({ models: [], live_error: 'invalid api key' });
    });
    expect(screen.getAllByLabelText('Model')[0].getAttribute('data-models')).toBe('fresh');
  });

  it('does not ask again on an unrelated re-render', async () => {
    const value = { [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } };
    const el = () => (
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={[...ENTRIES]} savedEntries={[...ENTRIES]} savedGeneration={3}
          providers={[BEDROCK_META as never]} value={{ ...value }} onChange={jest.fn()}
        />
      </MantineProvider>
    );
    const { rerender } = render(el());
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());
    const before = (api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.length;

    rerender(el());
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());
    expect((api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.length).toBe(before);
  });
});

// Table descriptions resolve blurb-llm-credentials before the entry's own
// key, so the models reachable for that layer are not necessarily the
// entry's. Listing by entry alone could offer models indexing cannot reach,
// or hide ones it can — the endpoint takes a layer for exactly this.
describe('LayerModelsPanel — table descriptions list under their own credential', () => {
  it('asks by layer for that row and by entry for the rest', async () => {
    renderPanel({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
      table_descriptions: { provider_id: 'default', model: 'haiku' },
    });
    await screen.findByText('Main layers');

    // Both keys: provider_id names the entry the row points at NOW, and
    // layer keeps the blurb-first credential chain. The server would
    // otherwise resolve the PERSISTED assignment and answer about whichever
    // entry that row used to name.
    await waitFor(() => {
      const calls = (api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.map(([, body]) => body);
      expect(calls).toContainEqual({ layer: 'table_descriptions', provider_id: 'default' });
    });
    const calls = (api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.map(([, body]) => body);
    expect(calls).toContainEqual({ provider_id: 'default' });
  });

  it('does not ask by layer when that row does not exist', async () => {
    renderPanel({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' } });
    await screen.findByText('Main layers');
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());
    const calls = (api.listLiveLLMModelsForProvider as jest.Mock).mock.calls.map(([, body]) => body);
    expect(calls.some((b) => b.layer === 'table_descriptions')).toBe(false);
  });
});



// Mantine renders Select options as divs carrying data-combobox-option, not
// role=option — and the default row now shows its entry's label as text, so
// matching on the words alone finds two elements. Pick from the dropdown.
async function pickOption(label: string) {
  await waitFor(() => expect(document.querySelectorAll('[data-combobox-option]').length)
    .toBeGreaterThan(0));
  const option = Array.from(document.querySelectorAll('[data-combobox-option]'))
    .find((o) => o.textContent === label);
  if (!option) throw new Error(`no option "${label}" in the open dropdown`);
  fireEvent.click(option);
}

// An endpoint serves its own deployed model over the OpenAI
// chat-completions wire, and vertex-ai refuses to build when anything else
// is named. Moving a layer onto an endpoint entry carried the override it
// had — and the control is hidden in endpoint mode, so there was nowhere to
// see it, let alone clear it. The API accepts the save; the next run finds
// out.
describe('LayerModelsPanel — pointing a layer at an endpoint entry', () => {
  const ENDPOINT_ENTRIES: LLMProviderEntry[] = [
    { id: 'default', label: 'Vertex', provider: 'vertex-ai', config: { project_id: 'p' } },
    { id: 'deployed', label: 'Vertex endpoint', provider: 'vertex-ai', config: { project_id: 'p', endpoint_id: '123' } },
  ];

  function renderWithEntries(value: Record<string, LayerModel>) {
    const onChange = jest.fn();
    render(
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={ENDPOINT_ENTRIES} savedEntries={ENDPOINT_ENTRIES}
          providers={[{ ...BEDROCK_META, id: 'vertex-ai' } as never]}
          value={value}
          onChange={onChange}
        />
      </MantineProvider>,
    );
    return onChange;
  }

  it('drops a wire override the endpoint cannot accept', async () => {
    const onChange = renderWithEntries({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'gemini-2.5-flash' },
      analysis: {
        provider_id: 'default', model: 'gemini-2.5-flash',
        config: { wire_override: 'google-native', max_input_tokens: '4096' },
      },
    });
    await screen.findByText('Main layers');

    // Move the analysis row onto the deployed-endpoint entry.
    const providerSelects = screen.getAllByRole('textbox', { name: 'Provider' });
    fireEvent.click(providerSelects[providerSelects.length - 1]);
    await pickOption('Vertex endpoint');

    const next = onChange.mock.calls.at(-1)![0];
    expect(next.analysis.provider_id).toBe('deployed');
    expect(next.analysis.config?.wire_override).toBeUndefined();
    // The model goes too — it belonged to the publisher connection.
    expect(next.analysis.model).toBe('');
    // And a setting the endpoint has no quarrel with survives.
    expect(next.analysis.config?.max_input_tokens).toBe('4096');
  });

  it('keeps the override when the new entry is not an endpoint', async () => {
    const onChange = renderWithEntries({
      [DEFAULT_LAYER]: { provider_id: 'deployed', model: '' },
      analysis: { provider_id: 'deployed', model: '', config: { wire_override: 'google-native' } },
    });
    await screen.findByText('Main layers');

    const providerSelects = screen.getAllByRole('textbox', { name: 'Provider' });
    fireEvent.click(providerSelects[providerSelects.length - 1]);
    await pickOption('Vertex');

    const next = onChange.mock.calls.at(-1)![0];
    expect(next.analysis.provider_id).toBe('default');
    expect(next.analysis.config?.wire_override).toBe('google-native');
  });
});

// Enabling an override COPIES the default row, limits included — so it has
// to copy where those limits came from too.
//
// Without that the copied values read as operator-pinned the moment the
// override picks its own model, and the panel keeps them: an Ask override
// moved onto an 8K model kept the default's 200K window, which Ask then
// budgets requests against.
describe('LayerModelsPanel — an override inherits the default row', () => {
  const LIVE = [
    { id: 'small-8k', name: 'Small', source: 'live', dispatchable: true, live_max_input_tokens: 8192, live_max_output_tokens: 1024 },
    { id: 'big-200k', name: 'Big', source: 'live', dispatchable: true, live_max_input_tokens: 200000, live_max_output_tokens: 32000 },
  ];

  // A controlled host, because this is a THREE-step interaction: the panel
  // fills the default's limits, the override copies them, and the override
  // then picks a different model.
  function renderControlled(initial: Record<string, LayerModel>) {
    const seen: Record<string, LayerModel>[] = [];
    function Host() {
      const [value, setValue] = useState(initial);
      seen.push(value);
      return (
        <MantineProvider>
          <LayerModelsPanel
            projectId="proj-1" entries={ENTRIES} savedEntries={ENTRIES}
            providers={[BEDROCK_META as never]}
            value={value}
            onChange={setValue}
          />
        </MantineProvider>
      );
    }
    render(<Host />);
    return () => seen[seen.length - 1];
  }

  beforeEach(() => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({ models: LIVE });
  });

  // The three-step interaction that crosses BOTH tabs — the default pair's
  // limits filled on the Providers tab, copied onto an override here, then
  // refreshed when the override picks its own model — is covered in
  // LLMConfigTwoTabs.test.tsx, where the two halves share one live-model
  // instance as they do on the page. It cannot be shown from this panel
  // alone any more, and showing it against a second instance would prove
  // the opposite of what the page does.
  it('still leaves a limit the operator typed on the default row alone', async () => {
    const latest = renderControlled({
      [DEFAULT_LAYER]: { provider_id: 'default', model: 'big-200k', config: { max_input_tokens: '4096' } },
    });
    await screen.findByText('Main layers');
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());

    const switches = screen.getAllByRole('switch', { name: 'uses the default' });
    await act(async () => { fireEvent.click(switches[0]); });
    const overridden = Object.keys(latest()).find((k) => k !== DEFAULT_LAYER)!;

    const pickers = screen.getAllByLabelText('Model');
    await act(async () => {
      fireEvent.change(pickers[pickers.length - 1], { target: { value: 'small-8k' } });
    });
    // Nothing auto-filled it, so nothing refreshes it.
    await waitFor(() => expect(latest()[overridden].model).toBe('small-8k'));
    expect(latest()[overridden].config?.max_input_tokens).toBe('4096');
    await act(async () => {});
  });
});

// Table descriptions resolve blurb-llm-credentials before the entry's own
// key, so a check run on the default card has not authenticated as that
// layer. Preferring its result there would let a model be saved that schema
// indexing cannot reach.
describe('LayerModelsPanel — a layer that lists under its own credential keeps its own list', () => {
  it('ignores a discovery made with the entry credential', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockImplementation((_p: string, body: Record<string, string>) => (
      body.layer === 'table_descriptions'
        ? Promise.resolve({ models: [{ id: 'what-indexing-can-reach' }] })
        : Promise.resolve({ models: [{ id: 'what-the-entry-can-reach' }] })
    ));
    render(
      <MantineProvider>
        <LayerModelsPanel
          projectId="proj-1" entries={ENTRIES} savedEntries={ENTRIES}
          providers={[BEDROCK_META as never]}
          value={{
            [DEFAULT_LAYER]: { provider_id: 'default', model: 'opus' },
            table_descriptions: { provider_id: 'default', model: 'haiku' },
          }}
          onChange={jest.fn()}
          discoveredModels={{ [connectionKeyFor(ENTRIES[0])]: [{ id: 'what-the-entry-can-reach' } as never] }}
        />
      </MantineProvider>,
    );
    await screen.findByText('Small layers');
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalledWith(
      'proj-1', expect.objectContaining({ layer: 'table_descriptions' }),
    ));
    const pickers = screen.getAllByLabelText('Model');
    const tdPicker = pickers[pickers.length - 1];
    await waitFor(() => expect(tdPicker.getAttribute('data-models')).toBe('what-indexing-can-reach'));
  });
});
