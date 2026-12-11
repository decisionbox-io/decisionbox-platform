/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { useState } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { DefaultLayerModel } from '@/components/projects/DefaultLayerModel';
import { useLiveLayerModels } from '@/components/projects/useLiveLayerModels';
import { connectionKeyFor } from '@/components/projects/LLMProvidersPanel';
import type { LLMProviderEntry, LayerModel, LiveModel } from '@/lib/api';

// The DEFAULT pair is edited beside the connection it is chosen from, on the
// reserved entry's card. It used to live on the other tab, where the save
// could not write the tab it sat on — so the credential typed next to the
// connection had nowhere to go and every reload threw it away. These tests
// moved here with the behaviour.

jest.mock('@/components/projects/WarehouseConfigPanel', () => ({
  TestConnectionButton: ({ label }: { label?: string }) => <button type="button">{label || 'Test'}</button>,
}));
jest.mock('@/components/common/LLMModelField', () => ({
  // data-models exposes the list the card handed this picker: the real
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
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  api: {
    listLiveLLMModelsForProvider: jest.fn().mockResolvedValue({ models: [] }),
  },
}));

import { api } from '@/lib/api';

const ENTRY: LLMProviderEntry = { id: 'default', label: 'Bedrock — Opus', provider: 'bedrock' };

const BEDROCK_META = {
  id: 'bedrock', name: 'Bedrock', description: '', auth_methods: [],
  // Bedrock really does declare wire_override: a customer-named deployment's
  // wire cannot be inferred from the model id.
  config_fields: [
    { key: 'wire_override', label: 'Wire override', required: false, type: 'string', placeholder: '', description: 'Override wire dispatch', default: '', options: [] },
  ],
};

// `source` is not decoration: the picker shows only rows the upstream
// endpoint reported, so a list of catalogue-only rows is an empty picker.
// A fixture without it was testing a response shape the API cannot return.
const LIVE: LiveModel[] = [
  { id: 'big-200k', name: 'Big', source: 'live', dispatchable: true, live_max_input_tokens: 200000, live_max_output_tokens: 8192 } as never,
  { id: 'small-8k', name: 'Small', source: 'live', dispatchable: true, live_max_input_tokens: 8192, live_max_output_tokens: 1024 } as never,
];

/**
 * A host that owns the row, so a write can be read back the way the settings
 * page reads it — and that owns the live-model instance, because the real one
 * is shared with the per-layer tab.
 */
function renderCard(opts: {
  row?: LayerModel;
  entry?: LLMProviderEntry;
  entries?: LLMProviderEntry[];
  savedEntries?: LLMProviderEntry[];
  providers?: unknown[];
  discoveredModels?: Record<string, LiveModel[]>;
  savedGeneration?: number;
  credentialsPending?: string[];
  draftCredentialIds?: string[];
} = {}) {
  const seen: LayerModel[] = [];
  function Host() {
    const [row, setRow] = useState<LayerModel>(opts.row ?? { provider_id: 'default', model: 'opus' });
    seen.push(row);
    const live = useLiveLayerModels({
      projectId: 'proj-1',
      entries: opts.entries ?? [opts.entry ?? ENTRY],
      savedEntries: opts.savedEntries ?? [opts.entry ?? ENTRY],
      savedGeneration: opts.savedGeneration ?? 0,
      discoveredModels: opts.discoveredModels,
      credentialsPending: opts.credentialsPending,
      draftCredentialIds: opts.draftCredentialIds,
    });
    live.useAutoLoad(['default'], connectionKeyFor(opts.savedEntries?.[0] ?? opts.entry ?? ENTRY));
    return (
      <MantineProvider>
        <DefaultLayerModel
          projectId="proj-1"
          entry={opts.entry ?? ENTRY}
          providers={(opts.providers ?? [BEDROCK_META]) as never}
          row={row}
          onChange={setRow}
          live={live}
        />
      </MantineProvider>
    );
  }
  render(<Host />);
  return () => seen[seen.length - 1];
}

beforeEach(() => {
  jest.clearAllMocks();
  (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({ models: [] });
});

describe('DefaultLayerModel — it carries the model settings', () => {
  it('offers the token caps and the wire override', async () => {
    renderCard();
    expect(await screen.findByLabelText('Max input tokens')).toBeInTheDocument();
    expect(screen.getByLabelText('Max output tokens')).toBeInTheDocument();
    expect(screen.getByLabelText('Wire override')).toBeInTheDocument();
  });

  it('writes a wire override onto the row', async () => {
    const latest = renderCard();
    fireEvent.change(await screen.findByLabelText('Wire override'), { target: { value: 'anthropic-messages' } });
    expect(latest().config?.['wire_override']).toBe('anthropic-messages');
  });

  it('hides the wire override on a provider that does not declare it', async () => {
    renderCard({
      entry: { id: 'default', label: 'Claude', provider: 'claude' },
      providers: [{ id: 'claude', name: 'Claude', description: '', config_fields: [], auth_methods: [] }],
    });
    await screen.findByLabelText('Max input tokens');
    expect(screen.queryByLabelText('Wire override')).not.toBeInTheDocument();
  });
});

// The default row always uses the reserved entry — the API refuses anything
// else, because the legacy mirror an older agent image reads resolves its
// credential from a fixed key. A picker here produced a selection that could
// never be saved; on this card there is nothing to pick, because the card IS
// the connection.
describe('DefaultLayerModel — the row is pinned to the reserved entry', () => {
  it('offers no connection choice at all', async () => {
    renderCard();
    await screen.findByLabelText('Model');
    expect(screen.queryByLabelText('Provider')).not.toBeInTheDocument();
  });

  it('keeps writing the reserved entry onto the row', async () => {
    const latest = renderCard({ row: { model: 'opus' } });
    fireEvent.change(await screen.findByLabelText('Model'), { target: { value: 'sonnet' } });
    expect(latest().provider_id).toBe('default');
    expect(latest().model).toBe('sonnet');
  });

  it('names the per-layer tab as where a layer gets its own', async () => {
    renderCard();
    await screen.findByLabelText('Model');
    expect(screen.getByText(/Per-layer models/)).toBeInTheDocument();
  });
});

describe('DefaultLayerModel — a failed model load can be retried', () => {
  it('offers a reload and asks again', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockRejectedValueOnce(new Error('404'));
    renderCard();
    const reload = await screen.findByRole('button', { name: 'Reload models' });

    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({ models: LIVE });
    await act(async () => { fireEvent.click(reload); });
    await waitFor(() => expect(
      screen.getByLabelText('Model').getAttribute('data-models'),
    ).toBe('big-200k,small-8k'));
  });

  it('offers Reload when the API reported a live error', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({
      models: [], live_error: 'upstream refused',
    });
    renderCard();
    expect(await screen.findByRole('button', { name: 'Reload models' })).toBeInTheDocument();
  });
});

// The server can only answer about a connection it HAS. Asking about an
// edited one returns the stored entry's models, which would then be offered
// against the new provider — and saved against a connection that cannot
// serve them.
describe('DefaultLayerModel — an edited connection has no model list yet', () => {
  const SAVED: LLMProviderEntry = { id: 'default', provider: 'bedrock', config: { region: 'us-east-1' } };
  const EDITED: LLMProviderEntry = { id: 'default', provider: 'ollama', config: { base_url: 'http://x' } };

  it('does not ask the server about a connection it has not got', async () => {
    renderCard({ entry: EDITED, savedEntries: [SAVED] });
    await screen.findByLabelText('Model');
    await act(async () => {});
    expect(api.listLiveLLMModelsForProvider).not.toHaveBeenCalled();
  });

  it('offers the models the providers tab discovered for the edited connection', async () => {
    renderCard({
      entry: EDITED,
      savedEntries: [SAVED],
      providers: [{ id: 'ollama', name: 'Ollama', description: '', config_fields: [], auth_methods: [] }],
      discoveredModels: { [connectionKeyFor(EDITED)]: LIVE },
    });
    const picker = await screen.findByLabelText('Model');
    expect(picker.getAttribute('data-models')).toBe('big-200k,small-8k');
  });

  it('leaves the picker empty when nothing was discovered for it', async () => {
    renderCard({
      entry: EDITED,
      savedEntries: [SAVED],
      providers: [{ id: 'ollama', name: 'Ollama', description: '', config_fields: [], auth_methods: [] }],
      discoveredModels: {},
    });
    const picker = await screen.findByLabelText('Model');
    expect(picker.getAttribute('data-models')).toBe('');
  });

  // Keyed by the CONNECTION, not the entry id: an entry can be repointed
  // again, and the list discovered for Ollama was still offered after the
  // entry was switched to vLLM.
  it('does not offer a list discovered before the connection changed again', async () => {
    const AGAIN: LLMProviderEntry = { id: 'default', provider: 'ollama', config: { base_url: 'http://y' } };
    renderCard({
      entry: AGAIN,
      savedEntries: [SAVED],
      providers: [{ id: 'ollama', name: 'Ollama', description: '', config_fields: [], auth_methods: [] }],
      discoveredModels: { [connectionKeyFor(EDITED)]: LIVE },
    });
    const picker = await screen.findByLabelText('Model');
    expect(picker.getAttribute('data-models')).toBe('');
  });
});

// Without this an uncatalogued gateway model's real window is recorded
// nowhere: everything downstream budgets against the global fallback, so a
// model advertising 8K is handed prompts sized for a much larger one.
describe('DefaultLayerModel — selecting a model records its reported limits', () => {
  beforeEach(() => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({ models: LIVE });
  });

  /** Resolves once the picker actually holds the fetched list. */
  async function loadedPicker() {
    const picker = await screen.findByLabelText('Model');
    await waitFor(() => expect(picker.getAttribute('data-models')).not.toBe(''));
    return picker;
  }

  it('prefills the token limits the endpoint reported', async () => {
    const latest = renderCard({ row: { provider_id: 'default', model: '' } });
    await loadedPicker();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'small-8k' } });
    });
    expect(latest().config?.['max_input_tokens']).toBe('8192');
    expect(latest().config?.['max_output_tokens']).toBe('1024');
  });

  it('never overwrites a limit the operator typed', async () => {
    const latest = renderCard({
      row: { provider_id: 'default', model: '', config: { max_input_tokens: '4096' } },
    });
    await loadedPicker();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'small-8k' } });
    });
    expect(latest().config?.['max_input_tokens']).toBe('4096');
  });

  it('clears its own stale value when the new model reports none', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({
      models: [...LIVE, { id: 'unknown', name: 'Unknown', source: 'live', dispatchable: true } as never],
    });
    const latest = renderCard({ row: { provider_id: 'default', model: '' } });
    await loadedPicker();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'small-8k' } });
    });
    expect(latest().config?.['max_input_tokens']).toBe('8192');
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'unknown' } });
    });
    expect(latest().config?.['max_input_tokens']).toBeUndefined();
  });

  // It cannot tell "we filled this" from an operator who pinned the limit to
  // the number the model reports — which is the obvious thing to type. They
  // then switched model and watched their 8192 become 200000, or vanish.
  it('leaves a typed limit alone even when it matches the current model', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({
      models: [...LIVE, { id: 'unknown', name: 'Unknown', source: 'live', dispatchable: true } as never],
    });
    const latest = renderCard({
      row: { provider_id: 'default', model: 'small-8k', config: { max_input_tokens: '8192' } },
    });
    await loadedPicker();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'unknown' } });
    });
    expect(latest().config?.['max_input_tokens']).toBe('8192');
  });
});

describe('DefaultLayerModel — the connection test', () => {
  it('is offered once the connection is stored', async () => {
    renderCard();
    expect(await screen.findByRole('button', { name: 'Test default model' })).toBeInTheDocument();
  });

  // It exercises the project's default layer, which the server can only
  // answer about once the connection and the model are stored.
  it('is withheld while the connection is not stored', async () => {
    renderCard({
      entry: { id: 'default', provider: 'ollama', config: { base_url: 'http://x' } },
      savedEntries: [{ id: 'default', provider: 'bedrock' }],
      providers: [{ id: 'ollama', name: 'Ollama', description: '', config_fields: [], auth_methods: [] }],
    });
    await screen.findByLabelText('Model');
    expect(screen.queryByRole('button', { name: 'Test default model' })).not.toBeInTheDocument();
  });
});

// A replacement credential typed without touching the connection leaves it
// SAVED, so the fetched list still described what the old key could reach. A
// key with narrower access showed models the project could no longer use, and
// a broader one hid models it now could.
describe('DefaultLayerModel — a checked credential beats a fetched list', () => {
  it('shows what Check connection found for this connection', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({
      models: [{ id: 'what-the-old-key-reached', name: 'Old', source: 'live', dispatchable: true } as never],
    });
    renderCard({
      // The connection is unchanged — stored and edited are the same — so
      // nothing marks it unsaved. The replacement CREDENTIAL is what makes
      // the check the better answer, and it is the only thing that does: a
      // typed key leaves the connection identical, so the form is the only
      // place that knows the draft is still in force.
      discoveredModels: { [connectionKeyFor(ENTRY)]: LIVE },
      draftCredentialIds: ['default'],
    });
    const picker = await screen.findByLabelText('Model');
    await waitFor(() => expect(picker.getAttribute('data-models')).toBe('big-200k,small-8k'));
  });

  // Check connection finding nothing and Reload models finding something are
  // both answers about this connection, and the useful one is the list.
  // Preferring the empty array left Reload unable to fill the picker.
  it('does not let an empty discovery hide a populated fetch', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({ models: LIVE });
    renderCard({ discoveredModels: { [connectionKeyFor(ENTRY)]: [] } });
    const picker = await screen.findByLabelText('Model');
    await waitFor(() => expect(picker.getAttribute('data-models')).toBe('big-200k,small-8k'));
  });

  it('falls back to the fetched list when nothing has been checked', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({
      models: [{ id: 'from-the-server', name: 'Server', source: 'live', dispatchable: true } as never],
    });
    renderCard();
    const picker = await screen.findByLabelText('Model');
    await waitFor(() => expect(picker.getAttribute('data-models')).toBe('from-the-server'));
  });
});

// The test runs server-side with the STORED credential, so on a connection
// whose replacement key has not landed it would send the previous one to the
// new host. The same question the automatic listing asks, asked once.
describe('DefaultLayerModel — the connection test waits for the credential', () => {
  it('is withheld while a replacement credential is pending', async () => {
    renderCard({ credentialsPending: ['default'] });
    await screen.findByLabelText('Model');
    expect(screen.queryByRole('button', { name: 'Test default model' })).not.toBeInTheDocument();
  });
});

// A catalogue-only answer is an empty picker, so a later successful listing
// must be able to replace it — and Reload must stay on offer until there is
// something to pick.
describe('DefaultLayerModel — a catalogue-only answer is not an answer', () => {
  it('lets a successful fetch replace it', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({ models: LIVE });
    renderCard({
      discoveredModels: {
        [connectionKeyFor(ENTRY)]: [
          { id: 'catalogue-only', name: 'Catalogue', source: 'catalog', dispatchable: false } as never,
        ],
      },
    });
    const picker = await screen.findByLabelText('Model');
    await waitFor(() => expect(picker.getAttribute('data-models')).toBe('big-200k,small-8k'));
  });

  it('keeps Reload on offer while only catalogue rows are known', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({
      models: [{ id: 'catalogue-only', name: 'Catalogue', source: 'catalog', dispatchable: false } as never],
    });
    renderCard();
    expect(await screen.findByRole('button', { name: 'Reload models' })).toBeInTheDocument();
  });
});

// --- review round 21 --------------------------------------------------

// An enabled button in front of a call that does nothing is the same dead
// end as a disabled Save with nothing saying why.
//
// "Reload models" was offered on the narrow question — is the list on screen
// usable — while reloadModelsFor also asks whether the server can be asked
// at all. For a connection the form has moved away from, or one whose
// credential has not landed, it returns immediately: no request, no message,
// no change. The card's own Check connection is the control that works
// there, because it can use the draft.
describe('DefaultLayerModel — the reload control is withheld when nothing can be asked', () => {
  const RELOAD = /Reload models/i;

  it('offers it for a stored connection whose list is empty', async () => {
    renderCard();
    expect(await screen.findByRole('button', { name: RELOAD })).toBeInTheDocument();
  });

  it('withholds it while the credential has not landed', async () => {
    renderCard({ credentialsPending: ['default'] });
    await act(async () => {});
    expect(screen.queryByRole('button', { name: RELOAD })).not.toBeInTheDocument();
  });

  it('withholds it for a connection the form has moved away from', async () => {
    renderCard({
      entry: { id: 'default', provider: 'ollama', config: { base_url: 'http://new-host' } },
      savedEntries: [{ id: 'default', provider: 'bedrock' }],
      providers: [BEDROCK_META, { id: 'ollama', name: 'Ollama', description: '', auth_methods: [], config_fields: [] }],
    });
    await act(async () => {});
    expect(screen.queryByRole('button', { name: RELOAD })).not.toBeInTheDocument();
  });
});

// --- review round 22 --------------------------------------------------

// The reload control answered one question and a half: is there anything to
// choose from, OR did the last fetch report an error. The error belongs to
// the FETCHED list while what is on screen may be a discovery — so the
// button appeared beside a perfectly good list, and succeeding stored a list
// modelsFor does not return, which made the control vanish without the
// models changing.
describe('DefaultLayerModel — no reload beside a list that is already usable', () => {
  it('withholds it when a discovery is answering, whatever the fetch said', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({
      // What the API returns when upstream discovery failed: a 200, rows it
      // could only take from the catalogue, and the error beside them.
      models: [{ id: 'catalogue-only', name: 'Catalogue', source: 'catalogue', dispatchable: true }],
      live_error: 'upstream listing failed',
    });
    renderCard({
      discoveredModels: { [connectionKeyFor(ENTRY)]: LIVE },
      draftCredentialIds: ['default'],
    });
    await act(async () => {});

    // The discovered list is what the picker is offering.
    expect((await screen.findByLabelText('Model')).getAttribute('data-models'))
      .toBe('big-200k,small-8k');
    expect(screen.queryByRole('button', { name: /Reload models/i })).not.toBeInTheDocument();
  });
});

// --- review round 23 --------------------------------------------------

// A discovery is a DRAFT-TIME answer, and once the draft is gone it is the
// weaker one. The project probe runs the real credential chain; a draft
// check on an edited connection with no key typed reaches the endpoint as
// whatever the form says and no credential, which is not what a run does.
//
// Preferring it past the save therefore hid models the saved connection can
// call and offered ones it cannot.
describe('DefaultLayerModel — a draft discovery does not outlive the draft', () => {
  const FETCHED = [
    { id: 'what-the-stored-credential-reaches', name: 'Stored', source: 'live', dispatchable: true },
  ];

  it('prefers the project probe once the connection and credential are stored', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({ models: FETCHED });
    renderCard({
      // Checked while the connection was edited, then saved: the connection
      // now matches, nothing was typed, and nothing landed — so the
      // discovery survives the save with nothing to retire it.
      discoveredModels: { [connectionKeyFor(ENTRY)]: LIVE },
    });
    const picker = await screen.findByLabelText('Model');
    await waitFor(() => expect(picker.getAttribute('data-models'))
      .toBe('what-the-stored-credential-reaches'));
  });

  // And while the credential IS a draft it still wins, which is the case the
  // discovery exists for.
  it('still prefers the discovery while a key is typed', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({ models: FETCHED });
    renderCard({
      discoveredModels: { [connectionKeyFor(ENTRY)]: LIVE },
      draftCredentialIds: ['default'],
    });
    const picker = await screen.findByLabelText('Model');
    await waitFor(() => expect(picker.getAttribute('data-models')).toBe('big-200k,small-8k'));
  });
});
