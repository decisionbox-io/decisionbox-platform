/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import {
  LLMProvidersPanel, ProviderEntryForm, connectionKeyFor, entriesFrom, entryFormsFrom,
  pendingCredentialWrites,
} from '@/components/projects/LLMProvidersPanel';

jest.mock('@/components/projects/WarehouseConfigPanel', () => ({
  TestConnectionButton: () => <button type="button">Test LLM Connection</button>,
}));
// The real component hands onLoad the IN-FLIGHT config, credential included
// (ProviderCredentialsPhase.handleLoad builds it). The mock does the same, so
// which endpoint the panel then asks is testable.
jest.mock('@/components/ProviderCredentialsPhase', () => ({
  ProviderCredentialsPhase: ({ value, onChange, onLoad, children, hasStoredCredential }: {
    value: { provider: string; authMethod: string; config: Record<string, string>; apiKey: string };
    onChange: (next: { provider: string; authMethod: string; config: Record<string, string>; apiKey: string }) => void;
    onLoad: (cfg: Record<string, string>) => Promise<{ liveError?: string } | unknown>;
    children?: React.ReactNode;
    // The real component disables its load button when a credential is
    // needed and neither a typed nor a stored one is available, so whether
    // the panel reports a stored one IS the behaviour under test.
    hasStoredCredential?: boolean;
  }) => (
    <div data-has-stored-credential={hasStoredCredential ? 'yes' : 'no'}>
      {/*
        * The two inputs the real phase has, so a test can prove a card
        * still ACCEPTS a provider and a credential rather than merely
        * rendering. Labelled distinctly from the panel's own "Name".
        *
        * WRAPPED in their labels rather than linked by id: the panel
        * renders one of these per card, and a shared id would point every
        * card's label at the FIRST card's input, so a multi-card test
        * could not reach the connection it meant.
        */}
      <label>
        mock provider
        <input
          value={value.provider}
          onChange={(e) => onChange({ ...value, provider: e.currentTarget.value })}
        />
      </label>
      <label>
        mock api key
        <input
          value={value.apiKey}
          onChange={(e) => onChange({ ...value, apiKey: e.currentTarget.value })}
        />
      </label>
      <button
        type="button"
        onClick={() => {
          const cfg: Record<string, string> = { ...value.config };
          if (value.authMethod) cfg.auth_method = value.authMethod;
          if (value.apiKey) cfg.api_key = value.apiKey;
          // The real component shows what onLoad reports beside the
          // connection; without that a test cannot tell a check that failed
          // from one that found nothing.
          void onLoad(cfg).then((r) => {
            const el = document.querySelector('[data-live-error]');
            if (el) el.textContent = (r as { liveError?: string } | undefined)?.liveError ?? '';
          });
        }}
      >
        Check connection
      </button>
      <span data-live-error="" />
      {children}
    </div>
  ),
  emptyCredentials: () => ({ provider: '', authMethod: '', config: {}, apiKey: '' }),
}));
jest.mock('@/lib/api', () => {
  const actual = jest.requireActual('@/lib/api');
  return {
    ...actual,
    api: {
      listLiveLLMModelsForProvider: jest.fn().mockResolvedValue({ models: [] }),
      listLiveLLMModels: jest.fn().mockResolvedValue({ models: [] }),
    },
  };
});

import { api } from '@/lib/api';
import {
  UseLiveLayerModels, useLiveLayerModels,
} from '@/components/projects/useLiveLayerModels';

const PROVIDERS = [
  { id: 'bedrock', name: 'Bedrock', description: '', config_fields: [], auth_methods: [] },
] as never[];

function form(partial: Partial<ProviderEntryForm> & { id: string }): ProviderEntryForm {
  return { label: '', provider: 'bedrock', authMethod: '', config: {}, apiKey: '', isNew: false, ...partial };
}

function renderPanel(
  value: ProviderEntryForm[],
  layersByProviderId: Record<string, string[]> = {},
  onChange = jest.fn(),
) {
  render(
    <MantineProvider>
      <LLMProvidersPanel
        projectId="proj-1"
        providers={PROVIDERS}
        value={value}
        onChange={onChange}
        secrets={[]}
        layersByProviderId={layersByProviderId}
        savedIds={value.map((f) => f.id)}
      />
    </MantineProvider>,
  );
  return onChange;
}

describe('LLMProvidersPanel', () => {
  // The default entry is a SLOT, not a pointer. An older agent image reads
  // its credential from the fixed llm-credentials key, so it cannot be
  // removed or renamed.
  it('does not offer to remove the default entry', () => {
    renderPanel([form({ id: 'default' }), form({ id: 'cheap' })]);
    expect(screen.queryByRole('button', { name: /Remove default/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Remove cheap/i })).toBeInTheDocument();
  });

  it('blocks removing an entry a layer still uses, and names the layers', () => {
    renderPanel(
      [form({ id: 'default' }), form({ id: 'cheap' })],
      { cheap: ['exploration', 'sql_repair'] },
    );
    expect(screen.getByRole('button', { name: /Remove cheap/i })).toBeDisabled();
    expect(screen.getByText(/used by 2 layers/i)).toBeInTheDocument();
  });

  it('allows removing an entry no layer uses', async () => {
    const onChange = renderPanel([form({ id: 'default' }), form({ id: 'cheap' })]);
    fireEvent.click(screen.getByRole('button', { name: /Remove cheap/i }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls[0][0].map((f: ProviderEntryForm) => f.id)).toEqual(['default']);
  });

  // The id is derived from the name and never shown. What it keys — the
  // stored credential, and every layer row pointing at this entry — is why
  // renaming a SAVED entry must not move it.
  it('renaming a saved entry changes the label, not the id', () => {
    const onChange = renderPanel([form({ id: 'default' }), form({ id: 'cheap', label: 'Cheap' })]);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Cheap and fast' } });
    const next = onChange.mock.calls.at(-1)![0];
    expect(next[1].label).toBe('Cheap and fast');
    expect(next[1].id).toBe('cheap');
  });

  it('derives a new entry id from the name as it is typed', () => {
    const onChange = renderPanel([form({ id: 'default' }), form({ id: '', isNew: true })]);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'DeepInfra — open weights' } });
    const next = onChange.mock.calls.at(-1)![0];
    expect(next[1].id).toBe('deepinfra-open-weights');
  });

  it('says so when a name yields nothing the secret backends could store', () => {
    renderPanel([form({ id: 'default' }), form({ id: '', label: '—', isNew: true })]);
    expect(screen.getByText(/at least one letter or digit/i)).toBeInTheDocument();
  });

  it('reports a duplicate id rather than letting two entries collide', () => {
    renderPanel([form({ id: 'default' }), form({ id: 'dup' }), form({ id: 'dup' })]);
    expect(screen.getByText(/Duplicate provider id: dup/i)).toBeInTheDocument();
  });
});

describe('entry form conversion', () => {
  it('synthesises a default entry for a project that has none', () => {
    const forms = entryFormsFrom([{ id: 'cheap', provider: 'bedrock' }]);
    expect(forms[0].id).toBe('default');
    expect(forms[0].isNew).toBe(true);
  });

  it('puts the default entry first — it is what every layer inherits', () => {
    const forms = entryFormsFrom([
      { id: 'cheap', provider: 'bedrock' },
      { id: 'default', provider: 'bedrock' },
    ]);
    expect(forms[0].id).toBe('default');
  });

  it('reads an id-less stored entry as the default', () => {
    const forms = entryFormsFrom([{ id: '', provider: 'bedrock' }]);
    expect(forms.filter((f) => f.id === 'default')).toHaveLength(1);
  });

  // A credential never belongs in the project document, and a model is the
  // layer's choice — not the connection's.
  it('strips the credential and the model from a saved entry config', () => {
    const entries = entriesFrom([
      form({ id: 'default', config: { region: 'us-east-1', model: 'opus', credentials_json: 'sk-leak' }, authMethod: 'iam_role' }),
    ]);
    expect(entries[0].config).toEqual({ region: 'us-east-1', auth_method: 'iam_role' });
  });

  it('drops an entry with no provider chosen rather than saving a blank one', () => {
    expect(entriesFrom([form({ id: 'default' }), form({ id: 'half', provider: '' })])).toHaveLength(1);
  });

  it('writes each typed credential under its own entry key', () => {
    const writes = pendingCredentialWrites([
      form({ id: 'default', apiKey: 'sk-a' }),
      form({ id: 'cheap', apiKey: 'sk-b' }),
      form({ id: 'untouched' }),
    ]);
    // The ENTRY id travels with each write, because one that fails leaves
    // its connection holding a key that does not match its host, and that
    // is tracked per entry.
    expect(writes).toEqual([
      { id: 'default', key: 'llm-credentials', value: 'sk-a' },
      { id: 'cheap', key: 'llm-credentials-6368656170', value: 'sk-b' },
    ]);
  });
});

// "Check connection" must exercise the connection the user is looking at.
//
// Two ways it did not: an entry the server has never seen was looked up by
// id and came back not found, and an entry whose credential had just been
// replaced was checked with the OLD stored one — reporting healthy for a key
// that would fail the next run.
describe('LLMProvidersPanel — which connection "Check connection" checks', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  function clickCheck(index: number) {
    fireEvent.click(screen.getAllByRole('button', { name: 'Check connection' })[index]);
  }

  it('checks an unsaved entry with the values in the form', async () => {
    render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1"
          providers={PROVIDERS}
          value={[form({ id: 'default' }), form({ id: 'new-one', isNew: true, config: { region: 'eu-west-1' } })]}
          onChange={jest.fn()}
          secrets={[]}
          layersByProviderId={{}}
          savedIds={['default']}
        />
      </MantineProvider>,
    );
    clickCheck(1);
    await waitFor(() => expect(api.listLiveLLMModels).toHaveBeenCalledWith('bedrock', { region: 'eu-west-1' }));
    expect(api.listLiveLLMModelsForProvider).not.toHaveBeenCalled();
  });

  it('checks a replaced credential rather than the stored one', async () => {
    renderPanel([form({ id: 'default', apiKey: 'the-new-key' })]);
    clickCheck(0);
    await waitFor(() => expect(api.listLiveLLMModels).toHaveBeenCalledWith('bedrock', { api_key: 'the-new-key' }));
    expect(api.listLiveLLMModelsForProvider).not.toHaveBeenCalled();
  });

  it('reads an untouched saved entry through the entry, so no key need be retyped', async () => {
    const forms = [form({ id: 'default' }), form({ id: 'cheap' })];
    render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1" providers={PROVIDERS} value={forms} onChange={jest.fn()}
          secrets={[]} layersByProviderId={{}} savedIds={['default', 'cheap']}
          savedEntries={entriesFrom(forms)}
        />
      </MantineProvider>,
    );
    clickCheck(1);
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalledWith('proj-1', { provider_id: 'cheap' }));
    expect(api.listLiveLLMModels).not.toHaveBeenCalled();
  });

  // The third way it did not. Switching a SAVED entry to another provider
  // without typing a key left isNew false and the id saved, so the check
  // went through the entry and answered about the connection the user had
  // just left — and its models were then reported as the new connection's,
  // which the Models tab offers. The stored key is not sent: it belongs to
  // the provider that was replaced.
  it('checks a repointed saved entry in flight, with only what the form holds', async () => {
    const saved = entriesFrom([form({ id: 'default' })]);
    const repointed = [form({ id: 'default', provider: 'ollama', config: { base_url: 'http://localhost:11434' } })];
    render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1" providers={PROVIDERS} value={repointed} onChange={jest.fn()}
          secrets={[]} layersByProviderId={{}} savedIds={['default']}
          savedEntries={saved}
        />
      </MantineProvider>,
    );
    clickCheck(0);
    await waitFor(() => expect(api.listLiveLLMModels)
      .toHaveBeenCalledWith('ollama', { base_url: 'http://localhost:11434' }));
    expect(api.listLiveLLMModelsForProvider).not.toHaveBeenCalled();
  });

  it('files what it discovered under the connection it checked', async () => {
    (api.listLiveLLMModels as jest.Mock).mockResolvedValueOnce({
      models: [{ id: 'qwen3', display_name: 'Qwen3', wire: '', source: 'live', dispatchable: true }],
    });
    const saved = entriesFrom([form({ id: 'default' })]);
    const repointed = [form({ id: 'default', provider: 'ollama', config: { base_url: 'http://localhost:11434' } })];
    const discovered = jest.fn();
    render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1" providers={PROVIDERS} value={repointed} onChange={jest.fn()}
          secrets={[]} layersByProviderId={{}} savedIds={['default']}
          savedEntries={saved} onModelsDiscovered={discovered}
        />
      </MantineProvider>,
    );
    clickCheck(0);
    // Keyed by the OLLAMA connection — filed under the entry id, this list
    // would still be offered after the entry was repointed again.
    // The third argument is the credential-draft generation the check
    // started with, so a late answer from an abandoned draft can be dropped.
    await waitFor(() => expect(discovered).toHaveBeenCalledWith(
      connectionKeyFor(entriesFrom(repointed)[0]),
      [{ id: 'qwen3', display_name: 'Qwen3', wire: '', source: 'live', dispatchable: true }],
      undefined,
    ));
    expect(discovered).not.toHaveBeenCalledWith(
      connectionKeyFor(saved[0]), expect.anything(), expect.anything(),
    );
  });
});

// "Test LLM Connection" tests the project's DEFAULT layer. Rendered inside a
// secondary entry's card it answered about a different connection entirely,
// so a broken secondary showed a green tick.
// The default-layer connection test moved onto the DEFAULT MODEL section of
// the reserved card, because that is the pair it exercises — and the card was
// carrying two buttons with the same target once the model arrived beside the
// connection. Its own tests live in DefaultLayerModel.test.tsx.
describe('LLMProvidersPanel — the default-layer test button', () => {
  it('is not offered by the connection half alone', () => {
    renderPanel([form({ id: 'default' }), form({ id: 'cheap' })]);
    expect(screen.queryByRole('button', { name: 'Test LLM Connection' })).not.toBeInTheDocument();
  });
});

// A saved entry on a single-method provider usually has no explicit
// config.auth_method, and ProviderCredentialsPhase hides the selector for a
// single-method provider while auto-selecting only when the PROVIDER changes.
// Left empty, such an entry rendered neither a selector nor a credential
// input — so its key could not be entered or rotated without switching
// provider and back. The previous editor pre-selected the sole method.
describe('entryFormsFrom — the sole auth method', () => {
  const META = [
    { id: 'openai', name: 'OpenAI', description: '', config_fields: [], auth_methods: [{ id: 'api_key', label: 'API key', fields: [] }] },
    { id: 'bedrock', name: 'Bedrock', description: '', config_fields: [], auth_methods: [{ id: 'keys', label: 'Keys', fields: [] }, { id: 'role', label: 'Role', fields: [] }] },
  ] as never[];

  it('is pre-selected for a stored entry that names none', () => {
    const forms = entryFormsFrom([{ id: 'default', provider: 'openai' }], META);
    expect(forms[0].authMethod).toBe('api_key');
  });

  it('is left for the user to pick when the provider has several', () => {
    const forms = entryFormsFrom([{ id: 'default', provider: 'bedrock' }], META);
    expect(forms[0].authMethod).toBe('');
  });

  it('never overrides a stored choice', () => {
    const forms = entryFormsFrom([{ id: 'default', provider: 'bedrock', config: { auth_method: 'role' } }], META);
    expect(forms[0].authMethod).toBe('role');
  });
});

// A new entry's id is editable, so keying the card on it gave React a
// different element on every keystroke: the card remounted, the input it
// replaced was the focused one, and focus was lost after each character.
describe('LLMProvidersPanel — editing a new entry\'s id', () => {
  it('keeps the same input element across keystrokes', () => {
    const onChange = jest.fn();
    const { rerender } = render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1" providers={PROVIDERS}
          value={[form({ id: 'default' }), form({ id: 'p', label: 'p', isNew: true })]}
          onChange={onChange} secrets={[]} layersByProviderId={{}} savedIds={['default']}
        />
      </MantineProvider>,
    );
    const before = screen.getByDisplayValue('p');

    // The next keystroke: the panel is re-rendered with the longer name,
    // and the id derived from it moves too — which is exactly what keying
    // the card on the id would have remounted on.
    rerender(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1" providers={PROVIDERS}
          value={[form({ id: 'default' }), form({ id: 'pr', label: 'pr', isNew: true })]}
          onChange={onChange} secrets={[]} layersByProviderId={{}} savedIds={['default']}
        />
      </MantineProvider>,
    );
    const after = screen.getByDisplayValue('pr');

    // The SAME DOM node, which is what keeps the caret where the user left it.
    expect(after).toBe(before);
  });
});

// The reserved default entry has no id field and no remove button — it is
// fixed, and deleting it would leave the project with no entry owning the
// llm-credentials key an older image reads.
//
// A NEW card whose id the user has typed as "default" is not that entry.
// Treating it as one took both controls away the moment the word was
// complete, while duplicate-id validation blocked the save — so the only
// way out was a reload, discarding every other unsaved edit.
// The reserved entry is fixed and cannot be removed, and it is the only one
// with no name of its own to edit. A user naming their own connection
// "Default" must not land on that slot — the id an older agent image reads
// credentials from.
describe('LLMProvidersPanel — the reserved entry', () => {
  it('does not hand a new entry a reserved id, however it is named', () => {
    const onChange = renderPanel([form({ id: 'default' }), form({ id: '', isNew: true })]);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Default' } });
    const next = onChange.mock.calls.at(-1)![0];
    expect(next[1].id).not.toBe('default');
    expect(next[1].id).toBe('default-2');
  });

  it('keeps "blurb" out of reach too', () => {
    const onChange = renderPanel([form({ id: 'default' }), form({ id: '', isNew: true })]);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Blurb' } });
    expect(onChange.mock.calls.at(-1)![0][1].id).toBe('blurb-2');
  });

  it('has no name field of its own, and cannot be removed', () => {
    renderPanel([form({ id: 'default' }), form({ id: 'cheap' })]);
    // Only the secondary is nameable, and only it can be removed.
    expect(screen.getAllByLabelText('Name')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Remove default' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove cheap' })).toBeInTheDocument();
  });
});

// The connection IS stored, so with the credential field empty this card
// would otherwise check it through the entry, server-side, with the
// credential the server still holds — which for a connection just repointed
// is the previous host's key, sent to the new host.
describe('LLMProvidersPanel — a pending credential withholds the check', () => {
  it('says so and does not offer a stored-credential check', () => {
    render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1"
          providers={[{ id: 'openai', name: 'OpenAI', description: '', config_fields: [], auth_methods: [{ id: 'api_key', name: 'API Key', fields: [{ key: 'api_key', label: 'API Key', type: 'credential', required: true, placeholder: '', description: '', default: '', options: [] }] }] } as never]}
          value={[{ id: 'default', label: '', provider: 'openai', authMethod: 'api_key', config: {}, apiKey: '', isNew: false }]}
          onChange={jest.fn()}
          secrets={[{ key: 'llm-credentials', masked: 'sk-***old', updated_at: '' }]}
          layersByProviderId={{}}
          savedIds={['default']}
          credentialsPending={['default']}
        />
      </MantineProvider>,
    );
    expect(screen.getByText(/its credential is not/)).toBeInTheDocument();
    // The stored credential is withheld, so with no key typed the real
    // component has nothing to check with and disables its control.
    expect(document.querySelector('[data-has-stored-credential="no"]')).not.toBeNull();
  });
});

// And with no replacement pending, a saved entry's stored credential is
// offered as before — a saved secondary connection has to be checkable
// without re-entering its secret.
describe('LLMProvidersPanel — a stored credential is offered when nothing is pending', () => {
  it('reports it to the credentials phase', () => {
    render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1"
          providers={[{ id: 'openai', name: 'OpenAI', description: '', config_fields: [], auth_methods: [] } as never]}
          value={[{ id: 'default', label: '', provider: 'openai', authMethod: 'api_key', config: {}, apiKey: '', isNew: false }]}
          onChange={jest.fn()}
          secrets={[{ key: 'llm-credentials', masked: 'sk-***old', updated_at: '' }]}
          layersByProviderId={{}}
          savedIds={['default']}
        />
      </MantineProvider>,
    );
    expect(document.querySelector('[data-has-stored-credential="yes"]')).not.toBeNull();
  });
});

// hasStoredCredential disables the FIRST Check connection, but onLoad is
// reached again from Refresh model list once the phase has advanced — and
// its saved-entry branch asks the server, which uses the credential it
// HOLDS. The guard has to be where the request is made.
describe('LLMProvidersPanel — a pending credential stops the request itself', () => {
  // Its own, because the file-wide mocks are cleared inside another describe
  // and "was this never called" is only an assertion about THIS test.
  beforeEach(() => { jest.clearAllMocks(); });

  // A provider that TAKES a key: the card has a credential field, it is
  // empty, and the connection is stored — so there is nothing to check with
  // except the credential the server holds, which is the one that does not
  // match.
  const KEYED = [{
    id: 'openai', name: 'OpenAI', description: '', config_fields: [],
    auth_methods: [{
      id: 'api_key', name: 'API Key', description: '',
      fields: [{
        key: 'api_key', label: 'API Key', type: 'credential', required: true,
        placeholder: '', description: '', default: '', options: [],
      }],
    }],
  }] as never[];

  it('does not ask the server about the entry while a replacement is pending', async () => {
    render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1"
          providers={KEYED}
          value={[form({ id: 'default', provider: 'openai', authMethod: 'api_key', apiKey: '' })]}
          onChange={jest.fn()}
          secrets={[{ key: 'llm-credentials', masked: 'sk-***old', updated_at: '' }]}
          layersByProviderId={{}}
          savedIds={['default']}
          savedEntries={entriesFrom([form({ id: 'default', provider: 'openai', authMethod: 'api_key' })])}
          credentialsPending={['default']}
        />
      </MantineProvider>,
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'Check connection' })[0]);
    await act(async () => {});
    expect(api.listLiveLLMModelsForProvider).not.toHaveBeenCalled();
    expect(api.listLiveLLMModels).not.toHaveBeenCalled();
  });

  // But a draft that takes NO key has nothing to type, and the draft route
  // reads no stored secret — so the check it would make is the honest one.
  // Refusing it stranded the recovery: switching a failed slot to Ollama
  // also clears the model, and Save needs one.
  it('still checks a pending connection whose auth method takes no key', async () => {
    render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1"
          providers={PROVIDERS}
          value={[form({ id: 'default', apiKey: '' })]}
          onChange={jest.fn()}
          secrets={[{ key: 'llm-credentials', masked: 'sk-***old', updated_at: '' }]}
          layersByProviderId={{}}
          savedIds={['default']}
          savedEntries={entriesFrom([form({ id: 'default' })])}
          credentialsPending={['default']}
        />
      </MantineProvider>,
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'Check connection' })[0]);
    await act(async () => {});
    // The form's own values, server-side, with no credential of any kind.
    expect(api.listLiveLLMModels).toHaveBeenCalled();
    // Never the route that would use the credential the server still holds.
    expect(api.listLiveLLMModelsForProvider).not.toHaveBeenCalled();
  });
});

// ...but only the STORED-entry route is the unsafe one, and refusing both
// stranded the recovery. An operator whose credential write failed is told
// to retype the key; typing it has to make the check work, because Save
// needs a model and a model needs a reachable connection.
describe('LLMProvidersPanel — a typed credential clears the pending refusal', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('checks the connection in flight rather than asking about the entry', async () => {
    render(
      <MantineProvider>
        <LLMProvidersPanel
          projectId="proj-1"
          providers={PROVIDERS}
          value={[form({ id: 'default', apiKey: 'the-retyped-key' })]}
          onChange={jest.fn()}
          secrets={[{ key: 'llm-credentials', masked: 'sk-***old', updated_at: '' }]}
          layersByProviderId={{}}
          savedIds={['default']}
          savedEntries={entriesFrom([form({ id: 'default' })])}
          credentialsPending={['default']}
        />
      </MantineProvider>,
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'Check connection' })[0]);
    await act(async () => {});
    // The typed key, against the form's own connection.
    expect(api.listLiveLLMModels).toHaveBeenCalledWith(
      'bedrock',
      expect.objectContaining({ api_key: 'the-retyped-key' }),
    );
    // Never the route that would use the credential the server still holds.
    expect(api.listLiveLLMModelsForProvider).not.toHaveBeenCalled();
  });
});

// --- review round 24 --------------------------------------------------

// A check on a SAVED, unedited connection asks the server about the stored
// entry, with the stored credential — the same question the shared
// model-list instance asks and caches. Asking it here separately and filing
// the answer as a draft DISCOVERY meant that once discoveries stopped
// outranking the stored cache, a successful check updated nothing the picker
// reads: a fresh result reported beside a stale list.
describe('LLMProvidersPanel — a check on a stored connection updates the shared list', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('writes it to the stored cache and files no discovery', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({
      models: [{ id: 'fresh-from-the-server', name: 'Fresh', source: 'live', dispatchable: true }],
    });
    const discovered = jest.fn();
    const seen: UseLiveLayerModels[] = [];
    function Host() {
      const entry = entriesFrom([form({ id: 'default' })])[0];
      const live = useLiveLayerModels({
        projectId: 'proj-1', entries: [entry], savedEntries: [entry],
      });
      seen.push(live);
      return (
        <MantineProvider>
          <LLMProvidersPanel
            projectId="proj-1"
            providers={PROVIDERS}
            value={[form({ id: 'default' })]}
            onChange={jest.fn()}
            secrets={[{ key: 'llm-credentials', masked: 'sk-***', updated_at: '' }]}
            layersByProviderId={{}}
            savedIds={['default']}
            savedEntries={[entry]}
            onModelsDiscovered={discovered}
            live={live}
          />
        </MantineProvider>
      );
    }
    render(<Host />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Check connection' })[0]);
    await act(async () => {});

    // The shared instance is what the pickers read.
    expect(seen[seen.length - 1].modelsFor('default')?.map((m) => m.id))
      .toEqual(['fresh-from-the-server']);
    // And it is not a draft answer, so nothing is filed as one.
    expect(discovered).not.toHaveBeenCalled();
  });
});

// --- review round 25 --------------------------------------------------

// A request that FAILED is not the same answer as an endpoint that served
// no models, and routing the stored-connection check through the shared
// instance lost the difference: that instance swallows a failure so a
// background load stays retryable, and the card reported success with no
// models and nothing to read.
describe('LLMProvidersPanel — a failed check on a stored connection says so', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('reports the request failure beside the connection', async () => {
    (api.listLiveLLMModelsForProvider as jest.Mock).mockRejectedValue(new Error('503 upstream'));
    const seen: UseLiveLayerModels[] = [];
    function Host() {
      const entry = entriesFrom([form({ id: 'default' })])[0];
      const live = useLiveLayerModels({
        projectId: 'proj-1', entries: [entry], savedEntries: [entry],
      });
      seen.push(live);
      return (
        <MantineProvider>
          <LLMProvidersPanel
            projectId="proj-1"
            providers={PROVIDERS}
            value={[form({ id: 'default' })]}
            onChange={jest.fn()}
            secrets={[{ key: 'llm-credentials', masked: 'sk-***', updated_at: '' }]}
            layersByProviderId={{}}
            savedIds={['default']}
            savedEntries={[entry]}
            live={live}
          />
        </MantineProvider>
      );
    }
    render(<Host />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Check connection' })[0]);
    await act(async () => {});

    expect(document.querySelector('[data-live-error]')?.textContent).toContain('503 upstream');
  });
});

// --- found live by Mohamed, 2026-12-08 ---------------------------------

// The reserved slot cannot be removed, SAVED OR NOT.
//
// The refusal was keyed on a condition that also asks whether the entry has
// been saved, so on a project with nothing stored — the one this change
// exists for — the slot offered a delete. Taking it left no entry with that
// id, no default-model editor, and no way back: Add provider derives an id
// from a name, and llmProviderIdFromName keeps every reserved id out of
// reach. A reload was the only cure.
// The remove refusal itself is covered by the block below, from #603.
describe('LLMProvidersPanel — the default pair on the unsaved reserved slot', () => {
  // The pair the deletion took with it. The default-model editor belongs to
  // this id, so it is on the card whether or not the slot has been saved —
  // which is the half that was fixed earlier, live, and never pinned by a
  // test. Its sibling is what went wrong above.
  function renderWithDefaultPair(value: ProviderEntryForm[]) {
    function Host() {
      const live = useLiveLayerModels({
        projectId: 'proj-1', entries: entriesFrom(value), savedEntries: entriesFrom(value),
      });
      return (
        <MantineProvider>
          <LLMProvidersPanel
            projectId="proj-1" providers={PROVIDERS} value={value}
            onChange={jest.fn()} secrets={[]} layersByProviderId={{}} savedIds={[]}
            defaultModel={{ provider_id: 'default', model: '' }}
            onDefaultModelChange={jest.fn()}
            live={live}
          />
        </MantineProvider>
      );
    }
    render(<Host />);
  }

  const DEFAULT_PAIR_COPY = /Every layer uses this unless it has one of its own/i;

  it('keeps the default-model section on the unsaved slot', async () => {
    renderWithDefaultPair([form({ id: 'default', isNew: true })]);
    await act(async () => {});
    expect(screen.getByText(DEFAULT_PAIR_COPY)).toBeInTheDocument();
  });

  it('puts it on no other entry', async () => {
    renderWithDefaultPair([form({ id: 'default', isNew: true }), form({ id: 'cheap' })]);
    await act(async () => {});
    // One card has it, and it is the reserved one.
    expect(screen.getAllByText(DEFAULT_PAIR_COPY)).toHaveLength(1);
  });
});

// #581 — the reserved slot on a project that has never been configured.
//
// Such a project arrives here with the blank entry entryFormsFrom unshifts,
// and that entry IS the reserved one: its id is already `default`, it just
// has nothing in it yet. Rendered as an ordinary new card it was handed a
// name field and a remove button, and both were one-way. Naming it moved
// its id off `default` (llmProviderIdFromName keeps every reserved id out
// of reach, so even typing "default" yields `default-2`); removing it
// dropped the only entry that could hold the id. The save gate requires an
// entry whose id is exactly `default`, and entryFormsFrom — the only thing
// that creates the slot — runs once, on load. So the save died with no
// route back, taking the credential already typed with the reload that was
// the only way out.
describe('LLMProvidersPanel — the reserved slot before it is saved', () => {
  const blankSlot = () => entryFormsFrom([], PROVIDERS);

  it('is the reserved entry, not an ordinary new one', () => {
    expect(blankSlot()).toEqual([expect.objectContaining({ id: 'default', isNew: true })]);
  });

  it('offers neither a name to edit nor a way to remove it', () => {
    renderPanel(blankSlot());
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Remove/i })).not.toBeInTheDocument();
  });

  // The same change must not freeze the entries that SHOULD be editable:
  // a secondary connection is named by the user and is removable while no
  // layer points at it.
  it('leaves a secondary entry added beside it nameable and removable', () => {
    const onChange = renderPanel([...blankSlot(), form({ id: '', isNew: true })]);
    expect(screen.getAllByLabelText('Name')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /^Remove/i })).toBeInTheDocument();
    // And each card edits its OWN entry: the second card's provider input
    // must reach the second form, not the reserved slot.
    fireEvent.change(screen.getAllByLabelText('mock provider')[1], { target: { value: 'claude' } });
    const next = onChange.mock.calls.at(-1)![0];
    expect(next[0]).toMatchObject({ id: 'default', provider: '' });
    expect(next[1]).toMatchObject({ provider: 'claude' });
  });

  // Taking the name field away must not take the card's REASON for existing
  // with it. Asserting only that the two controls are gone would pass just
  // as well if the whole card had stopped accepting input, and the point of
  // this slot is that a provider and a credential CAN be entered on it —
  // under the reserved id, which is what files the credential.
  it('still accepts a provider on the reserved slot, under the reserved id', () => {
    const onChange = renderPanel(blankSlot());
    fireEvent.change(screen.getByLabelText('mock provider'), { target: { value: 'openai' } });
    expect(onChange.mock.calls.at(-1)![0][0]).toMatchObject({ id: 'default', provider: 'openai' });
  });

  it('files a credential typed on it under the legacy llm-credentials key', () => {
    const onChange = renderPanel([{ ...blankSlot()[0], provider: 'openai' }]);
    fireEvent.change(screen.getByLabelText('mock api key'), { target: { value: 'a-key' } });
    const next = onChange.mock.calls.at(-1)![0][0];
    expect(next).toMatchObject({ id: 'default', apiKey: 'a-key' });
    // #604 added the ENTRY id to each write: a credential write can fail on
    // its own, and the entry it belongs to is what stays pending.
    expect(pendingCredentialWrites([next]))
      .toEqual([{ id: 'default', key: 'llm-credentials', value: 'a-key' }]);
  });
});
