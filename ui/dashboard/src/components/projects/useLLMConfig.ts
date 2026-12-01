'use client';

/**
 * The per-layer LLM configuration's load/edit/save lifecycle, shared by the
 * two settings tabs that show it and by the creation wizard.
 *
 * It is one hook rather than two panels with two saves because the halves are
 * not independent: a layer row referencing a provider entry that has not been
 * saved yet is a write the API refuses, and rightly. So the entries and the
 * layer rows go out in one PUT, with the credentials the user typed written
 * alongside.
 *
 * For a project that has never been configured the API seeds both halves from
 * its legacy fields, which is what makes the forced trip through settings a
 * review rather than a seventeen-row data-entry exercise. `seeded` says so,
 * so the UI can tell the user these values are derived and not yet saved.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { notifications } from '@mantine/notifications';
import {
  DEFAULT_LLM_PROVIDER_ID, LLMProviderEntry, LayerModel, Project, ProviderMeta,
  LiveModel, SecretEntryResponse, api, isValidLLMProviderId,
} from '@/lib/api';
import {
  ProviderEntryForm, connectionKeyFor, entriesFrom, entryFormsFrom,
  materialiseEntrySettings, pendingCredentialWrites,
} from './LLMProvidersPanel';
import { DEFAULT_LAYER } from './LayerModelsPanel';

export interface UseLLMConfig {
  loading: boolean;
  error: string | null;
  saving: boolean;
  /** True while the shown values are derived from the legacy fields. */
  seeded: boolean;
  configured: boolean;
  providers: ProviderMeta[];
  entryForms: ProviderEntryForm[];
  setEntryForms: (next: ProviderEntryForm[]) => void;
  layerModels: Record<string, LayerModel>;
  setLayerModels: (next: Record<string, LayerModel>) => void;
  secrets: SecretEntryResponse[];
  /** Entry ids already persisted, so only those offer a connection test. */
  savedIds: string[];
  /**
   * The entries AS STORED, which is what the server answers about.
   *
   * Separate from `entries` (the in-flight form) because the live-model
   * endpoint reads the persisted connection: a list fetched while the form
   * said something else describes the stored entry, not the edited one, and
   * caching it against the edited values is how a repointed entry kept
   * offering its old provider's models.
   */
  savedEntries: LLMProviderEntry[];
  /**
   * Incremented on every successful save.
   *
   * A credential-only save changes neither the provider nor the config, so
   * nothing about the stored connection moves — and anything downstream
   * that caches per connection would keep serving what it fetched with the
   * old key. This is the fact that a save happened, which no amount of
   * comparing the entries can tell you.
   */
  savedGeneration: number;
  /**
   * Models the Providers tab discovered with the credential in its form,
   * keyed by the CONNECTION they were discovered against — see
   * connectionKeyFor.
   *
   * The Models tab cannot ask the server about a connection that has not
   * been saved — the server would answer about the stored one — but the
   * Providers tab's own check CAN, because it posts the in-flight values.
   * Sharing the answer is what keeps "change a provider, pick its model,
   * save" possible in one pass: otherwise the model is cleared, the list
   * cannot load, and the save is blocked until a model is chosen.
   *
   * Keyed by connection rather than by entry id because an entry can be
   * repointed again: keyed by id, the list discovered for Ollama was still
   * offered after the entry was switched to vLLM, and those model ids could
   * be selected and saved against a connection that cannot serve them.
   */
  discoveredModels: Record<string, LiveModel[]>;
  reportDiscoveredModels: (connectionKey: string, models: LiveModel[]) => void;
  /** Layer keys per entry id, for the in-use removal guard. */
  layersByProviderId: Record<string, string[]>;
  /**
   * A user-facing reason the CONNECTIONS cannot be saved yet, or null.
   *
   * Only ever about the entries themselves, because the Providers tab can
   * write them on their own: the API takes `llm_providers` and
   * `layer_models` independently, and a project with entries but no rows
   * keeps `llm_config_version` at 0 — it is still unconfigured, still
   * gated, and no run can start on it.
   */
  providerError: string | null;
  /** A user-facing reason the per-layer MODELS cannot be saved yet. */
  modelError: string | null;
  /**
   * Both of the above, for a caller that saves the whole configuration in
   * one step — the creation wizard, where it genuinely is one step.
   */
  validationError: string | null;
  /**
   * Persists the configuration. Resolves TRUE when it was written and FALSE
   * when it was not — a failed credential write, a rejected project update,
   * or a validation error that stopped it before the request.
   *
   * It reports rather than rejects because the failure is already shown to
   * the user as a notification; the boolean is for a caller that must not act
   * on an unsaved configuration. A wizard that advanced on a resolved promise
   * moved the user past a step whose values were never stored.
   */
  save: () => Promise<boolean>;
  /**
   * Whether the connections can be written WITHOUT the layer rows, which is
   * the only situation that needs a second save button.
   *
   * False whenever the combined save would do (there is nothing to gain)
   * and whenever writing the entries alone could contradict something the
   * server already has — see the memo for the two ways it can.
   */
  canSaveConnectionsAlone: boolean;
  /**
   * Persists the CONNECTIONS and the credentials typed beside them, without
   * waiting for a model to be chosen. Writes `llm_providers` only.
   *
   * The two halves are two tabs, each with its own save button, so a button
   * that cannot write its own tab's contents is a broken affordance — and
   * the cost of that was the credential. A key typed on the Providers tab
   * had nowhere to go until a model was picked on another tab, so leaving
   * the page lost it, which is the complaint #581 ends on.
   *
   * Refuses unless `canSaveConnectionsAlone`.
   */
  saveProviders: () => Promise<boolean>;
  entries: LLMProviderEntry[];
}

export function useLLMConfig(projectId: string, onSaved?: (p: Project) => void): UseLLMConfig {
  // An empty projectId means there is nothing to load — the form a host passes
  // when it owns the lifecycle itself. Reporting `loading` for a fetch that
  // will never happen would strand whatever rendered it.
  const [loading, setLoading] = useState(Boolean(projectId));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [seeded, setSeeded] = useState(false);
  const [configured, setConfigured] = useState(false);
  const [providers, setProviders] = useState<ProviderMeta[]>([]);
  const [entryForms, setEntryForms] = useState<ProviderEntryForm[]>([]);
  const [layerModels, setLayerModels] = useState<Record<string, LayerModel>>({});
  const [secrets, setSecrets] = useState<SecretEntryResponse[]>([]);
  const [savedIds, setSavedIds] = useState<string[]>([]);
  const [savedEntries, setSavedEntries] = useState<LLMProviderEntry[]>([]);
  const [savedGeneration, setSavedGeneration] = useState(0);
  const [discoveredModels, setDiscoveredModels] = useState<Record<string, LiveModel[]>>({});
  const reportDiscoveredModels = useCallback((connectionKey: string, models: LiveModel[]) => {
    setDiscoveredModels((prev) => ({ ...prev, [connectionKey]: models }));
  }, []);

  const loadOnce = useRef(false);
  useEffect(() => {
    if (loadOnce.current || !projectId) return;
    loadOnce.current = true;
    Promise.all([api.getProjectLLMConfig(projectId), api.listLLMProviders()])
      .then(([cfg, provs]) => {
        setProviders(provs);
        setSeeded(cfg.seeded);
        setConfigured(cfg.configured);
        // The registry metadata goes in: a single-method provider's entry
        // needs its sole auth method pre-selected, or its credential input
        // never renders.
        setEntryForms(entryFormsFrom(cfg.providers, provs));
        // Model-scoped settings an API client put on an ENTRY move onto the
        // rows that use it, before entriesFrom strips them from the entry on
        // the next save. Otherwise saving anything at all silently dropped a
        // token limit or a wire override that was live.
        setLayerModels(materialiseEntrySettings(cfg.providers, cfg.layer_models || {}));
        // Every entry the server just described is one it can answer about,
        // SEEDED INCLUDED. A seeded entry is synthesised from project.llm
        // and project.blurb_llm, which are persisted — ProviderByID resolves
        // it through EffectiveProviders and reads its stored credential, so
        // both the connection check and the model list work on it.
        //
        // Treating a seeded project as having nothing saved broke the one
        // screen every legacy project has to pass through: no model list
        // would load for any layer, and the connection check went in flight
        // without the stored key, so migrating meant retyping a credential
        // to browse the models the save requires you to pick from. An entry
        // the user ADDS here is a different thing, and isNew already says so.
        setSavedIds(cfg.providers.map((e) => e.id || DEFAULT_LLM_PROVIDER_ID));
        // Normalised through the SAME round trip the in-flight entries take,
        // so the two are comparable. entryFormsFrom pre-selects a
        // single-method provider's sole auth_method and entriesFrom writes
        // it into the config, so a raw stored entry differs from an
        // untouched edited one — which made every such connection look
        // unsaved, and its model list never load.
        setSavedEntries(entriesFrom(entryFormsFrom(cfg.providers, provs)));
        api.listSecrets(projectId).then((s) => setSecrets(s || [])).catch(() => {});
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(false));
  }, [projectId]);

  /**
   * editEntries replaces the provider-entry forms, and follows the two
   * row-level consequences an entry edit has.
   *
   * A changed PROVIDER clears the models of every layer on that entry. A
   * model belongs to the provider it was picked from: repointing an entry
   * from OpenAI to Claude left every layer on it holding a model the new
   * provider does not serve, and validation only checks that a model is
   * non-empty, so the save went through and those layers called a model
   * that does not exist. The row-level picker already clears the model when
   * its entry changes; this is the same rule seen from the Providers tab.
   *
   * Gaining an ENDPOINT clears those layers' wire_override AND their model.
   * An endpoint serves its own model over its own wire: vertex-ai refuses to
   * build at all when a wire override is also set, and the OpenAI-compat
   * wire forwards the model id verbatim, so a leftover publisher id like
   * gemini-2.5-flash is sent to a serving container that does not know it.
   * The single-column form deleted the override as the endpoint was typed
   * and persisted an empty model in endpoint mode; after the split — the
   * endpoint on the entry, both of those on the row — nothing did either,
   * so the project saved cleanly and then failed on its next call.
   * Validation already accepts a blank model where an endpoint is set.
   */
  const editEntries = useCallback((next: ProviderEntryForm[]) => {
    const repointed = new Set<string>();
    const endpointed = new Set<string>();
    const endpointOf = (f: ProviderEntryForm | undefined) => (f?.config?.['endpoint_id'] ?? '').trim();
    for (const f of next) {
      const before = entryForms.find((p) => p.id === f.id);
      if (!before) continue;
      if (before.provider && f.provider && before.provider !== f.provider) {
        repointed.add(f.id);
      }
      if (!endpointOf(before) && endpointOf(f)) {
        endpointed.add(f.id);
      }
    }
    setEntryForms(next);
    if (repointed.size === 0 && endpointed.size === 0) return;
    setLayerModels((rows) => {
      const out: Record<string, LayerModel> = {};
      for (const [layer, row] of Object.entries(rows)) {
        const id = row.provider_id || DEFAULT_LLM_PROVIDER_ID;
        let edited = row;
        if (repointed.has(id) || endpointed.has(id)) edited = { ...edited, model: '' };
        if (endpointed.has(id) && edited.config?.['wire_override']) {
          const config = { ...edited.config };
          delete config['wire_override'];
          edited = { ...edited, config };
        }
        out[layer] = edited;
      }
      return out;
    });
  }, [entryForms]);

  const entries = useMemo(() => entriesFrom(entryForms), [entryForms]);

  const layersByProviderId = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const [layer, row] of Object.entries(layerModels)) {
      const id = row.provider_id || DEFAULT_LLM_PROVIDER_ID;
      (out[id] ||= []).push(layer === DEFAULT_LAYER ? 'the default' : layer);
    }
    for (const list of Object.values(out)) list.sort();
    return out;
  }, [layerModels]);

  /**
   * Why the CONNECTIONS cannot be written yet — nothing about models.
   *
   * Split from the model half because the two are two tabs with two save
   * buttons, and the API takes the two fields independently: a PUT carrying
   * only `llm_providers` leaves the stored rows alone, and leaves
   * `llm_config_version` at 0 while there are none, so the project stays
   * unconfigured and stays gated. Nothing about a half-written
   * configuration can start a run, which is what makes writing one half
   * safe.
   *
   * What that buys is the credential. It is typed on the Providers tab and
   * had nowhere to go until a model was chosen on another one, so every
   * route off the page lost it — the complaint #581 ends on.
   */
  const providerError = useMemo(() => {
    const ids = entries.map((e) => e.id);
    if (!ids.includes(DEFAULT_LLM_PROVIDER_ID)) {
      // Which of the two things is missing, because they need different
      // answers and only one of them has an answer on screen.
      //
      // The reserved slot is normally PRESENT and simply has no provider
      // yet — entryFormsFrom always supplies it and the panel offers no way
      // to remove it — which is the state every unconfigured project opens
      // in. "One provider must be the default" sent that user looking for a
      // control that marks an entry as the default, and there is none: the
      // default is a slot, not a pointer. So name the card they can act on.
      const slot = entryForms.find((f) => f.id === DEFAULT_LLM_PROVIDER_ID);
      return slot
        ? 'Choose a provider for the default connection — it is what every layer uses unless it names another.'
        : 'One provider must be the default — it is what every layer uses unless it names another.';
    }
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (dupes.length > 0) return `Duplicate provider id: ${dupes.join(', ')}.`;
    // Phrased as the NAME, which is the only half of this the user sees:
    // the id is derived from it and never shown, so naming an id they did
    // not type would be telling them about a field that is not on screen.
    const unnamed = entries.find((e) => !isValidLLMProviderId(e.id));
    if (unnamed) return 'Give every connection a name — it needs at least one letter or digit.';
    const noProvider = entryForms.find((f) => !f.provider);
    if (noProvider) return `Choose a provider for "${noProvider.label.trim() || noProvider.id}".`;
    return null;
  }, [entries, entryForms]);

  /**
   * Why the per-layer MODELS cannot be written yet.
   *
   * Nothing here checks that an entry is STORED, deliberately: the save
   * that writes the rows writes the entries alongside them, so a row can
   * never reach the server naming an entry the server has not got. That is
   * why only the providers half gained a save of its own and the models
   * half did not — writing rows alone would have to answer for the
   * ordering the API enforces (`layer_models[x]: no provider entry with id
   * "y"`), and there is nothing to gain by it.
   */
  const modelError = useMemo(() => {
    const defaultRow = layerModels[DEFAULT_LAYER];
    if (!defaultRow) return 'Pick a default model — it is what every layer without its own uses.';
    for (const [layer, row] of Object.entries(layerModels)) {
      const id = row.provider_id || DEFAULT_LLM_PROVIDER_ID;
      if (!entries.some((e) => e.id === id)) {
        return `"${layer}" names provider "${id}", which this project does not have.`;
      }
      const entry = entries.find((e) => e.id === id);
      const endpoint = (row.config?.['endpoint_id'] || entry?.config?.['endpoint_id'] || '').trim();
      // An endpoint serves its own model, so it may legitimately carry none.
      if (!row.model && !endpoint) return `Pick a model for "${layer === DEFAULT_LAYER ? 'the default' : layer}".`;
    }
    return null;
  }, [entries, layerModels]);

  const validationError = providerError ?? modelError;

  /**
   * Whether the entries can go out on their own.
   *
   * Two things make a connections-only write unsafe, and both are about
   * what the SERVER already holds rather than what the form shows.
   *
   * A stored layer ROW keeps its model when only `llm_providers` is sent —
   * the API leaves a field it was not given exactly as it was — so
   * repointing a connection this way leaves every layer on it asking the
   * new endpoint for the old endpoint's model, on a project that stays
   * runnable. Verified against a live server: a configured Bedrock project
   * repointed to Ollama kept `configured: true` and the row
   * `anthropic.claude-haiku-4-5…`.
   *
   * And where there are NO stored rows, `dualWriteLegacyLLM` returns early,
   * so the legacy mirror is not rewritten. On a project still being
   * migrated that mirror is live: `project.llm` would keep the old
   * endpoint while `llm-credentials` takes the key typed for the new one,
   * and an agent image older than the API reads exactly that pair. The
   * combined save has always avoided this by writing the two together.
   *
   * Neither applies to a project the server has described no connection
   * for — there is nothing yet to contradict — which is the case the
   * second button exists for. Otherwise the connection itself must be
   * unchanged, so that only a credential or a label is moving; a
   * credential is deliberately not part of a connection's identity, which
   * is what lets a key be rotated on its own.
   */
  const canSaveConnectionsAlone = useMemo(() => {
    // Nothing to gain: the whole configuration is valid, so the combined
    // save writes it in one request — and on a legacy project that is also
    // what keeps the seeded rows, which the API re-seeds only while BOTH
    // halves are empty.
    if (providerError !== null || modelError === null) return false;
    const hasStoredRows = configured;
    // Seeded entries are synthesised from project.llm, so a mirror exists
    // to go stale. `seeded` alone does not say that: the API reports it
    // whenever both halves are empty, including for a project with no
    // legacy LLM at all, which is why the entries are counted too.
    const hasLegacyMirror = seeded && savedEntries.length > 0;
    if (!hasStoredRows && !hasLegacyMirror) return true;
    return savedEntries.every((stored) => {
      const now = entries.find((e) => e.id === stored.id);
      return now !== undefined && connectionKeyFor(now) === connectionKeyFor(stored);
    });
  }, [providerError, modelError, configured, seeded, savedEntries, entries]);

  /**
   * writeConfig is the one save path; `includeModels` says whether the
   * per-layer rows go out with the entries.
   *
   * The API takes `llm_providers` and `layer_models` independently — a PUT
   * naming one leaves the other exactly as stored — so the halves really
   * can be written separately. What makes the half-written state safe is
   * the server, not this: `llm_config_version` is stamped back to 0 while
   * there are no rows, so a project with connections and no models is
   * still unconfigured, still gated, and still cannot start a run.
   *
   * The rows are never written WITHOUT the entries, which is the ordering
   * the API enforces (`layer_models[x]: no provider entry with id "y"`).
   * Keeping that direction in the one place it is decided is cheaper than
   * teaching the Models tab to detect it.
   */
  const writeConfig = useCallback(async (includeModels: boolean): Promise<boolean> => {
    if (!projectId) return false;
    setSaving(true);
    try {
      // The CONFIGURATION is written first, and only then the credentials.
      //
      // The other order is tempting — it means a saved entry is never
      // briefly without a credential — but it is wrong where it matters. A
      // secret write is an unrecoverable upsert over the live value, so if
      // the project update is then rejected (a reasoning default with no
      // table-description override is rejected server-side, for one), the
      // entry still points at its OLD endpoint while holding the key the
      // user typed for the NEW one: every call then sends that key to a
      // third party.
      //
      // This way a rejected update leaves the project exactly as it was, and
      // the window this opens is one request long and fails closed — the new
      // endpoint with the old key is an authentication error, not a
      // disclosure.
      const saved = await api.updateProject(projectId, includeModels
        ? { llm_providers: entries, layer_models: layerModels }
        : { llm_providers: entries });
      await Promise.all(
        pendingCredentialWrites(entryForms).map(({ key, value }) => api.setSecret(projectId, key, value)),
      );
      setEntryForms((prev) => prev.map((f) => ({ ...f, apiKey: '', isNew: false })));
      setSavedIds(entries.map((e) => e.id));
      setSavedEntries(entries);
      setSavedGeneration((n) => n + 1);
      setSeeded(false);
      // Only the rows make a project configured, and only ever upwards: a
      // project that was already configured is not un-configured by a save
      // that left its rows alone.
      if (includeModels) setConfigured(true);
      // Best-effort, and deliberately NOT part of whether the save
      // succeeded: listing secrets needs admin, while editing the
      // configuration does not. A member's valid save would otherwise be
      // reported as failed — and a wizard would refuse to advance past it —
      // because of a 403 on a metadata refresh that only feeds a badge.
      try {
        setSecrets((await api.listSecrets(projectId)) || []);
      } catch {
        /* the "credentials saved" badge stays as it was */
      }
      notifications.show({
        title: 'Saved',
        message: includeModels ? 'LLM configuration updated' : 'LLM connections updated',
        color: 'green',
      });
      onSaved?.(saved);
      return true;
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
      return false;
    } finally {
      setSaving(false);
    }
  }, [projectId, entries, entryForms, layerModels, onSaved]);

  const save = useCallback(async (): Promise<boolean> => {
    if (validationError) return false;
    return writeConfig(true);
  }, [validationError, writeConfig]);

  /**
   * The connections on their own, so a credential has somewhere to go the
   * moment it has been typed. Writes `llm_providers` and nothing else: the
   * layer rows are never published by this button, so a model drafted on
   * the other tab is not swept into a key rotation.
   */
  const saveProviders = useCallback(async (): Promise<boolean> => {
    if (!canSaveConnectionsAlone) return false;
    return writeConfig(false);
  }, [canSaveConnectionsAlone, writeConfig]);

  return {
    loading, error, saving, seeded, configured, providers,
    entryForms, setEntryForms: editEntries, layerModels, setLayerModels,
    secrets, savedIds, savedEntries, savedGeneration,
    discoveredModels, reportDiscoveredModels,
    layersByProviderId, providerError, modelError, validationError,
    canSaveConnectionsAlone, save, saveProviders, entries,
  };
}
