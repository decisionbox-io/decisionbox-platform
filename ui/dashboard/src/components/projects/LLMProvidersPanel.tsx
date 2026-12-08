'use client';

/**
 * The project's LLM provider entries: one or more named connections the
 * per-layer model picker chooses from.
 *
 * An entry is a CONNECTION — provider, auth method, region / base URL / TLS —
 * and nothing else. The model is a per-layer choice and lives in
 * <LayerModelsPanel>; keeping the two apart is what lets several layers share
 * one connection, which is what keeps a project on one model down to a single
 * provider instance at run time.
 *
 * The reserved "default" entry is a SLOT, not a pointer: "make this the
 * default" rewrites it. An agent or background worker
 * image older than this release resolves its credential from the fixed
 * llm-credentials key, so if any entry could be the default, promoting a
 * secondary would leave those images reading the wrong key — and failing
 * rather than degrading.
 *
 * Nothing here re-implements provider rendering: each entry composes the
 * shared <ProviderCredentialsPhase>, the same component the embedding editor
 * and the creation wizard use.
 */

import { useState } from 'react';
import {
  ActionIcon, Alert, Badge, Button, Card, Divider, Group, Stack, Text, TextInput,
  Tooltip,
} from '@mantine/core';
import { IconAlertCircle, IconPlus, IconShieldCheck, IconTrash } from '@tabler/icons-react';
import {
  api, DEFAULT_LLM_PROVIDER_ID, LayerModel, LLMProviderEntry, LiveModel,
  llmEntryDisplayName, llmProviderIdFromName,
  ProviderMeta, SecretEntryResponse, credentialFieldFor, isReservedLLMProviderId,
  isValidLLMProviderId,
  llmProviderSecretKey,
} from '@/lib/api';
import {
  CredentialsPhaseValue, ProviderCredentialsPhase, emptyCredentials,
} from '@/components/ProviderCredentialsPhase';
import { DefaultLayerModel } from './DefaultLayerModel';
import { UseLiveLayerModels } from './useLiveLayerModels';

/**
 * Config keys that describe the MODEL rather than the connection, and so
 * belong on a layer row. Mirrors llmlayer.ModelScopedKeys on the server,
 * which partitions a legacy config the same way.
 */
export const MODEL_SCOPED_KEYS = [
  'max_input_tokens', 'max_output_tokens', 'wire_override',
  'prompt_cache', 'reasoning_enabled',
];

/** One entry's form state. `apiKey` is write-only — never read back. */
export interface ProviderEntryForm {
  id: string;
  label: string;
  provider: string;
  authMethod: string;
  config: Record<string, string>;
  apiKey: string;
  /** True until saved: only then is the id frozen (it keys the secret). */
  isNew: boolean;
}

/**
 * entryFormsFrom builds the form state for a project's saved entries.
 *
 * `providers` is the registry metadata, and it is load-bearing rather than
 * decorative: a stored entry on a single-method provider (OpenAI, Claude,
 * Azure) usually has no explicit `config.auth_method`, and
 * ProviderCredentialsPhase hides the method selector for a single-method
 * provider while auto-selecting only when the PROVIDER changes. With the
 * method left empty, such an entry rendered neither a selector nor a
 * credential input — so its key could not be entered or rotated without
 * switching provider and back. The previous settings editor pre-selected the
 * sole method for exactly this reason.
 */
export function entryFormsFrom(
  entries: LLMProviderEntry[],
  providers: ProviderMeta[] = [],
): ProviderEntryForm[] {
  const soleAuthMethod = (providerID: string): string => {
    const methods = providers.find((p) => p.id === providerID)?.auth_methods ?? [];
    return methods.length === 1 ? methods[0].id : '';
  };
  const forms = entries.map((e) => ({
    id: e.id || DEFAULT_LLM_PROVIDER_ID,
    label: e.label || '',
    provider: e.provider,
    authMethod: e.config?.['auth_method'] || soleAuthMethod(e.provider),
    config: { ...(e.config || {}) },
    apiKey: '',
    isNew: false,
  }));
  if (!forms.some((f) => f.id === DEFAULT_LLM_PROVIDER_ID)) {
    forms.unshift({
      id: DEFAULT_LLM_PROVIDER_ID, label: '', provider: '', authMethod: '',
      config: {}, apiKey: '', isNew: true,
    });
  }
  // The default entry first: it is what every layer inherits.
  return forms.sort((a, b) => Number(b.id === DEFAULT_LLM_PROVIDER_ID) - Number(a.id === DEFAULT_LLM_PROVIDER_ID));
}

export function entriesFrom(forms: ProviderEntryForm[]): LLMProviderEntry[] {
  return forms
    .filter((f) => f.provider)
    .map((f) => {
      const config: Record<string, string> = Object.fromEntries(
        // `model` never belongs on an entry — it is the layer's choice — and
        // a credential never belongs in the project document.
        //
        // Nor do the MODEL-SCOPED settings. The credentials component seeds
        // a provider's metadata defaults into the form, and every
        // Anthropic-wire provider declares prompt_cache with a default of
        // true — so persisting the whole form put an invisible caching
        // setting on the connection, which the backend then merged UNDER
        // every row that does not set one. The Models tab showed the
        // default row's value while the layer ran with the entry's.
        Object.entries(f.config).filter(
          ([k]) => k !== 'model' && k !== 'credentials_json' && !MODEL_SCOPED_KEYS.includes(k),
        ),
      );
      if (f.authMethod) config.auth_method = f.authMethod;
      return { id: f.id, label: f.label || undefined, provider: f.provider, config };
    });
}

/**
 * Moves an entry's MODEL-scoped settings onto the layer rows that use it.
 *
 * entriesFrom strips those keys from the entry, because that is where they
 * belong — but only the dashboard partitions them. An entry written through
 * the API can carry max_input_tokens, max_output_tokens or wire_override,
 * and the backend merges an entry's config UNDER every row on it, so they
 * are live settings. Loading such a project and saving anything at all
 * dropped them: a silent loss of a token limit, or of the wire override a
 * custom deployment needs to be dispatchable at all.
 *
 * A row that sets the key already wins the merge, so it is left alone and
 * the result is the configuration that was already running — now visible in
 * the controls that own it.
 */
export function materialiseEntrySettings(
  entries: LLMProviderEntry[],
  rows: Record<string, LayerModel>,
): Record<string, LayerModel> {
  const scoped = new Map<string, Record<string, string>>();
  for (const e of entries) {
    const half = Object.entries(e.config ?? {}).filter(([k]) => MODEL_SCOPED_KEYS.includes(k));
    if (half.length > 0) scoped.set(e.id, Object.fromEntries(half));
  }
  if (scoped.size === 0) return rows;

  const out: Record<string, LayerModel> = {};
  for (const [layer, row] of Object.entries(rows)) {
    const half = scoped.get(row.provider_id || DEFAULT_LLM_PROVIDER_ID);
    if (!half) {
      out[layer] = row;
      continue;
    }
    const config = { ...half, ...(row.config ?? {}) };
    out[layer] = { ...row, config };
  }
  return out;
}

/**
 * The identity of the CONNECTION an entry describes, not just its id.
 *
 * An entry keeps its id when its provider, endpoint or configuration change
 * — that is what an id is for — so anything cached or discovered against the
 * id alone outlives the connection it describes. Keying by this instead means
 * a repointed entry simply misses, which is the honest answer.
 *
 * Config keys are sorted, because the same connection reaches this from two
 * directions: built from a form here, and decoded from the server there.
 * JSON.stringify would call those two different connections.
 */
export function connectionKeyFor(
  entry: { id: string; provider?: string; config?: Record<string, string> },
): string {
  const cfg = entry.config ?? {};
  const stable = Object.keys(cfg).sort().map((k) => `${k}=${cfg[k]}`).join('\u0001');
  return `${entry.id}\u0000${entry.provider ?? ''}\u0000${stable}`;
}

/**
 * Secret writes for the entries whose credential the user just typed.
 *
 * Carries the ENTRY id as well as the secret key, because a caller has to
 * know which connection each write belongs to: one that fails leaves its
 * connection holding a key that does not match its host, and that is tracked
 * per entry.
 */
export function pendingCredentialWrites(
  forms: ProviderEntryForm[],
): { id: string; key: string; value: string }[] {
  return forms
    .filter((f) => f.apiKey)
    .map((f) => ({ id: f.id, key: llmProviderSecretKey(f.id), value: f.apiKey }));
}

export interface LLMProvidersPanelProps {
  projectId: string;
  providers: ProviderMeta[];
  value: ProviderEntryForm[];
  onChange: (next: ProviderEntryForm[]) => void;
  secrets: SecretEntryResponse[];
  /** Layer keys using each entry id, so a removal can name what blocks it. */
  layersByProviderId: Record<string, string[]>;
  /** Entry ids the project has already saved — only those can be tested. */
  savedIds: string[];
  /**
   * The entries as the server has them, so an edited connection can be told
   * from a stored one. Without it a repointed entry is checked against the
   * connection it replaced.
   */
  savedEntries?: LLMProviderEntry[];
  /**
   * Reports the models a connection check discovered, keyed by the CONNECTION
   * they were discovered against, so the Models tab can offer them for a
   * connection the server has not been given yet — and cannot offer them for
   * a connection that has since changed again.
   */
  onModelsDiscovered?: (connectionKey: string, models: LiveModel[], generation?: string) => void;
  /**
   * The credential-draft generation to stamp a check with, so a late answer
   * from a draft the user has since abandoned or replaced is dropped rather
   * than repopulating the pickers.
   */
  credentialGeneration?: string;
  /**
   * The DEFAULT pair, edited on the reserved entry's card.
   *
   * Passed in rather than owned here because it is a layer ROW, which the
   * per-layer tab also edits — one state owner, two surfaces, the same
   * arrangement the entries themselves already have.
   *
   * All three together or none: without them the card renders the connection
   * alone, which is what a host that puts the default model somewhere else
   * wants.
   */
  defaultModel?: LayerModel;
  onDefaultModelChange?: (next: LayerModel) => void;
  /** The shared model-list instance — see DefaultLayerModelProps.live. */
  live?: UseLiveLayerModels;
  /**
   * Entry ids whose credential write has not landed.
   *
   * Their connection IS stored — so with the credential field empty this
   * card would otherwise check it through the entry, server-side, with the
   * credential the server still holds. For a connection that was just
   * repointed that is the previous host's key, sent to the new host. The
   * check is withheld until the replacement lands.
   */
  credentialsPending?: string[];
}

export function LLMProvidersPanel({
  projectId, providers, value, onChange, secrets, layersByProviderId, savedIds,
  savedEntries, onModelsDiscovered, defaultModel, onDefaultModelChange, live,
  credentialsPending, credentialGeneration,
}: LLMProvidersPanelProps) {
  const [liveModels, setLiveModels] = useState<Record<string, LiveModel[] | null>>({});

  const update = (index: number, next: Partial<ProviderEntryForm>) => {
    onChange(value.map((f, i) => (i === index ? { ...f, ...next } : f)));
  };

  const addEntry = () => {
    // No id: the NAME decides it. See setName.
    onChange([...value, {
      id: '', label: '', provider: '', authMethod: '',
      config: {}, apiKey: '', isNew: true,
    }]);
  };

  /**
   * Renames an entry, and for a NEW one re-derives its id.
   *
   * The id is machine identity — the secret key and what layer rows point
   * at — so it was being typed by the user purely because it freezes on
   * save. Deriving it from the name asks for one human thing instead of
   * two, and a saved entry's id is left exactly as it was: renaming must
   * not move the credential out from under it.
   */
  const setName = (index: number, label: string) => {
    const form = value[index];
    // A RESERVED id never moves, saved or not.
    //
    // The id is the secret key and what layer rows point at, and the reserved
    // ones are fixed by the API: layer_models.default must name `default`. The
    // slot a project with nothing stored opens on is that entry, and it is
    // `isNew` only in the sense that it has not been saved — so re-deriving
    // its id on a keystroke moved it off `default`, after which nothing in
    // the form could put it back and the default-model editor, which belongs
    // to that id, vanished with it.
    //
    // (#581 reaches the same dead end from the Name field's existence; this
    // closes it from the id's side, which is where the id is decided.)
    //
    // An id the form has not derived yet is UNDECIDED, not reserved: a
    // just-added entry carries no id and it is this function that gives it
    // one. (isReservedLLMProviderId normalizes the empty id to `default`,
    // which is right for a stored entry and wrong for a blank form.)
    const undecided = form.id === '';
    if (!form.isNew || (!undecided && isReservedLLMProviderId(form.id))) {
      update(index, { label });
      return;
    }
    const taken = value.filter((_, i) => i !== index).map((f) => f.id);
    update(index, { label, id: llmProviderIdFromName(label, taken) });
  };

  const removeEntry = (index: number) => {
    onChange(value.filter((_, i) => i !== index));
  };

  const duplicateIds = value
    .map((f) => f.id)
    .filter((id, i, all) => all.indexOf(id) !== i);

  return (
    <Stack gap="md">
      <Stack gap={2}>
        <Text fw={600}>LLM providers</Text>
        <Text size="xs" c="dimmed">
          One or more connections the per-layer model settings choose from. Each
          has its own credentials. The <b>default</b> entry is what a layer uses
          unless it names another.
        </Text>
      </Stack>

      {value.map((form, index) => {
        const inUseBy = layersByProviderId[form.id] || [];
        // The RESERVED default entry, which is always one the server sent:
        // its id is fixed and it cannot be removed. A new card whose id the
        // user has typed as "default" is not that entry — treating it as one
        // took away both the id field and the remove button the moment the
        // word was complete, while duplicate-id validation blocked the save,
        // leaving a reload as the only way out and every other edit lost.
        const isDefault = form.id === DEFAULT_LLM_PROVIDER_ID && !form.isNew;
        // The RESERVED slot, by its id alone — saved or not.
        //
        // What it owns: the default row, and the refusal to be REMOVED. The
        // second was keyed on `isDefault` instead, which also asks that the
        // entry has been saved — so on a project with nothing stored the
        // reserved slot offered a delete, and taking it left no entry with
        // that id, no default-model editor, and no way back: Add provider
        // derives an id from a name and llmProviderIdFromName keeps every
        // reserved id out of reach. A reload was the only cure, which is the
        // shape of dead end this whole change exists to remove. It got worse
        // when the default pair moved onto this card, because that is what
        // disappears with the entry.
        //
        // The entry that OWNS the default row: the id alone, saved or not.
        //
        // Not `isDefault`, which also asks that the entry has been saved —
        // and on a project with no stored configuration the reserved slot
        // entryFormsFrom unshifts is `isNew`, which is precisely the project
        // whose credential had nowhere to go. Gating the default pair on
        // `isDefault` would hide it on the only case that matters.
        //
        // No form can hold this id by accident: the only two things that
        // produce one are entryFormsFrom (the slot itself) and
        // llmProviderIdFromName, which keeps every reserved id out of reach.
        const isReservedSlot = form.id === DEFAULT_LLM_PROVIDER_ID;
        const secretKey = llmProviderSecretKey(form.id);
        const savedSecret = secrets.find((s) => s.key === secretKey);
        const idInvalid = !isValidLLMProviderId(form.id);
        const credentials: CredentialsPhaseValue = form.provider
          ? { provider: form.provider, authMethod: form.authMethod, config: form.config, apiKey: form.apiKey }
          : emptyCredentials();

        return (
          /*
            * Keyed by POSITION, not by the id. The id of a new entry is
            * editable, so keying on it gave React a different element on
            * every keystroke: the card remounted, the input it replaced was
            * the focused one, and the user lost focus after each character.
            */
          <Card key={index} withBorder padding="md" radius="md">
            <Stack gap="sm">
              <Group justify="space-between" align="flex-start">
                <Group gap="xs">
                  {isDefault ? (
                    <Badge color="blue" variant="light">default</Badge>
                  ) : (
                    // The NAME, with the derived id behind a tooltip. The id
                    // is still what the credential is filed under, so an
                    // operator looking in the secret store needs a way to
                    // find it — just not a form field.
                    <Tooltip
                      label={form.id
                        ? `id: ${form.id} · credential: ${llmProviderSecretKey(form.id)}`
                        : 'Name this connection to create it'}
                    >
                      <Badge variant="outline">
                        {form.label.trim()
                          || (form.provider
                            ? llmEntryDisplayName({ id: form.id, provider: form.provider }, providers)
                            : 'unnamed')}
                      </Badge>
                    </Tooltip>
                  )}
                  {inUseBy.length > 0 && (
                    <Tooltip label={inUseBy.join(', ')}>
                      <Badge variant="light" color="gray">
                        used by {inUseBy.length} {inUseBy.length === 1 ? 'layer' : 'layers'}
                      </Badge>
                    </Tooltip>
                  )}
                </Group>
                {!isReservedSlot && (
                  <Tooltip
                    disabled={inUseBy.length === 0}
                    label={`Reassign ${inUseBy.join(', ')} first`}
                  >
                    <ActionIcon
                      variant="subtle"
                      color="red"
                      aria-label={`Remove ${form.id}`}
                      disabled={inUseBy.length > 0}
                      onClick={() => removeEntry(index)}
                    >
                      <IconTrash size={16} />
                    </ActionIcon>
                  </Tooltip>
                )}
              </Group>

              {!isDefault && (
                <Group grow align="flex-start">
                  {/*
                    * Name only. The id is derived from it and never shown —
                    * it is the secret key and the layer rows' reference, not
                    * something a user should have to invent. The badge above
                    * carries it in a tooltip for anyone who needs to find
                    * the credential in the secret store.
                    */}
                  <TextInput
                    label="Name"
                    description="Shown wherever this connection is picked."
                    placeholder="e.g. DeepInfra — open weights"
                    value={form.label}
                    error={form.isNew && form.label.trim() !== '' && idInvalid
                      ? 'Use at least one letter or digit'
                      : undefined}
                    onChange={(e) => setName(index, e.currentTarget.value)}
                  />
                </Group>
              )}

              {savedSecret && (
                <Group gap="xs">
                  <IconShieldCheck size={14} color="var(--db-green-text)" />
                  <Text size="xs" fw={500}>Credentials saved</Text>
                  <Text size="xs" c="dimmed" style={{ fontFamily: 'monospace' }}>{savedSecret.masked}</Text>
                </Group>
              )}

              {credentialsPending?.includes(form.id) && (
                <Alert color="orange" icon={<IconAlertCircle size={16} />}>
                  This connection is saved but its credential is not. Type it
                  again and press <b>Save LLM configuration</b> — until it
                  lands, the connection is not checked and no layer can be
                  saved against it.
                </Alert>
              )}

              <ProviderCredentialsPhase<ProviderMeta>
                providers={providers}
                label="Provider"
                value={credentials}
                onChange={(next) => update(index, {
                  provider: next.provider,
                  authMethod: next.authMethod,
                  config: next.config,
                  apiKey: next.apiKey,
                })}
                loadButtonLabel="Check connection"
                // A saved entry's key is write-only, so the field is always
                // blank here — without this the button stayed disabled and a
                // saved secondary connection could not be checked at all
                // without re-entering its secret.
                // Not while a replacement is pending: the stored credential
                // is the one this save is replacing, and offering a check
                // that uses it would send it to the host just stored.
                hasStoredCredential={Boolean(savedSecret) && !credentialsPending?.includes(form.id)}
                onLoad={async (cfg) => {
                  // Which endpoint this check actually exercises matters, and
                  // the two routes answer different questions:
                  //
                  //   in flight  — the values in the form, credential
                  //                included. The only honest answer for an
                  //                entry the server has never seen, and the
                  //                only one that exercises a credential the
                  //                user has just replaced.
                  //   the entry  — the entry's STORED config and its
                  //                credential chain, so a saved entry needs
                  //                no key retyped and a secondary with no
                  //                secret of its own fails here exactly as it
                  //                would fail a run.
                  //
                  // A stored credential is deliberately never sent to a
                  // form-supplied endpoint: that combination is an
                  // exfiltration channel, not a connection check.
                  //
                  // An EDITED connection therefore goes in flight too, even
                  // with no key typed. Switching a saved Bedrock entry to
                  // Ollama left isNew false and the id saved, so the check
                  // queried the STORED Bedrock connection and reported its
                  // models as the new connection's — which the Models tab
                  // then offered, letting a Bedrock model id be saved
                  // against Ollama. It is also the only route that can
                  // reach the new endpoint at all: the stored key belongs
                  // to the provider the user just left, and is not sent.
                  // Stamped with the draft this check belongs to. The
                  // request outlives the field: clearing the key drops the
                  // cached list, but an answer already on its way landed
                  // afterwards and put it back.
                  const startedAt = credentialGeneration;
                  const typedCredential = Boolean(cfg['api_key'] || cfg['credentials_json']);
                  const [formEntry] = entriesFrom([form]);
                  const savedEntry = savedEntries?.find((e) => e.id === form.id);
                  const edited = Boolean(formEntry && savedEntry
                    && connectionKeyFor(formEntry) !== connectionKeyFor(savedEntry));
                  // A pending credential forces the IN-FLIGHT route and, with
                  // nothing typed, refuses.
                  //
                  // Only the stored-entry route is unsafe: it asks the server,
                  // which uses the credential it HOLDS — on a connection whose
                  // replacement has not landed, the previous host's key sent to
                  // the newly stored host. The draft route reads no stored
                  // credential at all, so blocking it only stranded the
                  // recovery: an operator switching provider to get out of the
                  // mess could not discover a model, and Save needs one.
                  //
                  // And only where this draft actually TAKES a key. A slot
                  // whose failed write was followed by a switch to Ollama —
                  // or to IAM Role — has no credential field to type into,
                  // and the draft route reads no stored secret, so the check
                  // it would make is the honest one. Refusing it stranded
                  // the recovery twice over: switching provider also clears
                  // the model, and Save needs one.
                  const pending = Boolean(credentialsPending?.includes(form.id));
                  const takesKey = Boolean(credentialFieldFor(
                    providers.find((p) => p.id === form.provider), form.authMethod,
                  ));
                  if (pending && takesKey && !typedCredential) {
                    return {
                      ok: true,
                      liveError: 'This connection\u2019s credential has not been saved yet. '
                        + 'Type it here to check the connection, then press Save LLM configuration.',
                    };
                  }
                  const inFlight = form.isNew || !savedIds.includes(form.id) || typedCredential || edited || pending;
                  try {
                    // The STORED-entry route goes through the shared
                    // model-list instance, which owns that cache and its own
                    // staleness guard. Asking the endpoint here instead
                    // filed the answer as a draft DISCOVERY — and once a
                    // discovery stopped outranking the stored cache, a
                    // successful check on a saved connection updated nothing
                    // the picker reads: a fresh result reported beside a
                    // stale list.
                    if (!inFlight && live) {
                      const answer = await live.reloadModelsFor(form.id);
                      setLiveModels((prev) => ({ ...prev, [form.id]: answer?.models ?? [] }));
                      // requestError first: the request failed, which is a
                      // different thing from the endpoint answering with no
                      // models, and reporting neither made a failed check
                      // read as a successful one.
                      return { ok: true, liveError: answer?.requestError ?? answer?.liveError };
                    }
                    if (!inFlight) {
                      // No shared instance: this card is being rendered on
                      // its own, so its own state is the only thing reading
                      // the answer and there is no cache to update.
                      const stored = await api.listLiveLLMModelsForProvider(
                        projectId, { provider_id: form.id },
                      );
                      setLiveModels((prev) => ({ ...prev, [form.id]: stored.models }));
                      return { ok: true, liveError: stored.live_error };
                    }
                    const resp = await api.listLiveLLMModels(form.provider, cfg);
                    setLiveModels((prev) => ({ ...prev, [form.id]: resp.models }));
                    // Keyed by the connection that was actually checked —
                    // `form` is this render's, so an edit made while the
                    // request was in flight cannot relabel the answer. Only
                    // the DRAFT route files one: its answer is about the
                    // form, which is what the server has not got.
                    if (formEntry) onModelsDiscovered?.(connectionKeyFor(formEntry), resp.models, startedAt);
                    return { ok: true, liveError: resp.live_error };
                  } catch (e: unknown) {
                    setLiveModels((prev) => ({ ...prev, [form.id]: null }));
                    return { ok: true, liveError: e instanceof Error ? e.message : String(e) };
                  }
                }}
              >
                <Text size="xs" c="dimmed">
                  {(liveModels[form.id]?.length ?? 0) > 0
                    ? `${liveModels[form.id]!.length} models reachable on this connection.`
                    : 'A layer that wants a different model gets one under Per-layer models.'}
                </Text>
              </ProviderCredentialsPhase>

              {/*
                * The DEFAULT pair, on the reserved card only. A secondary
                * entry has no default model: it exists to be named by a
                * layer's own row, and the API refuses a default row that
                * points anywhere but the reserved entry.
                *
                * Below the credentials phase rather than inside it, so the
                * model is chosen after the connection has been checked —
                * which is also the order that makes the discovered list
                * available to the picker.
                */}
              {isReservedSlot && defaultModel && onDefaultModelChange && live && (
                <>
                  <Divider />
                  <DefaultLayerModel
                    projectId={projectId}
                    entry={entriesFrom([form])[0]}
                    providers={providers}
                    row={defaultModel}
                    onChange={onDefaultModelChange}
                    live={live}
                    entryUnsaved={!savedIds.includes(form.id)}
                  />
                </>
              )}
            </Stack>
          </Card>
        );
      })}

      {duplicateIds.length > 0 && (
        <Alert color="red" icon={<IconAlertCircle size={16} />}>
          Duplicate provider id: {duplicateIds.join(', ')}. Each entry needs its own id.
        </Alert>
      )}

      <Group>
        <Button variant="light" leftSection={<IconPlus size={14} />} onClick={addEntry}>
          Add provider
        </Button>
      </Group>
    </Stack>
  );
}

export default LLMProvidersPanel;
