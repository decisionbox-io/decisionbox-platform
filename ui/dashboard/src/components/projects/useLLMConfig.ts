'use client';

/**
 * The per-layer LLM configuration's load/edit/save lifecycle, shared by the
 * two settings tabs that show it and by the creation wizard.
 *
 * It is one hook rather than two panels with their own state because the
 * halves are not independent: a layer row referencing a provider entry that
 * has not been saved yet is a write the API refuses, and rightly.
 *
 * That dependency runs ONE WAY, which is the whole shape of the two saves
 * here. Rows need entries. Entries do not need rows — stampLLMConfigVersion
 * puts the version back to 0 whenever there are none, so "connections stored,
 * no models" is a gated, unrunnable state the API already supports. So:
 *
 *   save()        the Providers tab's. The connections, the DEFAULT pair and
 *                 the typed credentials — a complete runnable configuration,
 *                 in one PUT, since the default model is edited beside the
 *                 connection it is chosen from.
 *   saveModels()  the per-layer tab's. layer_models alone, never a
 *                 connection, and only on a project that already has a
 *                 default pair.
 *
 * Both carry a revision pin, because both write the whole layer_models map
 * and a page loaded before someone else's edit would otherwise replace it.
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
  LiveModel, SecretEntryResponse, api, credentialFieldFor, isValidLLMProviderId,
} from '@/lib/api';
import {
  MODEL_SCOPED_KEYS, ProviderEntryForm, connectionKeyFor, entriesFrom,
  entryFormsFrom, materialiseEntrySettings, pendingCredentialWrites,
} from './LLMProvidersPanel';
import { DEFAULT_LAYER } from './LayerModelsPanel';
import { UseLiveLayerModels, useLiveLayerModels } from './useLiveLayerModels';

/**
 * Drops every discovery filed against any connection of these entries.
 *
 * connectionKeyFor starts each key with the entry id and a NUL, which is what
 * makes "every connection of this entry" askable — and asking it is the
 * point: one entry can have been checked against several connections, and a
 * list from a credential that is gone is not an answer about any of them.
 */
function dropDiscoveriesForEntries(
  discovered: Record<string, LiveModel[]>,
  entryIds: string[],
): Record<string, LiveModel[]> {
  const prefixes = entryIds.map((id) => `${id}\u0000`);
  const out: Record<string, LiveModel[]> = {};
  for (const [key, models] of Object.entries(discovered)) {
    if (prefixes.some((p) => key.startsWith(p))) continue;
    out[key] = models;
  }
  return out;
}

/** The two settings tabs the LLM configuration is spread across. */
export type LLMConfigTab = 'providers' | 'models';

/**
 * The revision to hold after a write: the one the server reports, and
 * otherwise the one we already had.
 *
 * NEVER an increment of our own. A save that changes nothing does not move
 * the server's revision, so guessing "it must be one more now" sent a pin
 * the server had never issued and the next edit came back a false 409 —
 * telling the user to reload a page that was not stale. Standing still is
 * the answer that is wrong in only one direction, and that direction is a
 * genuine conflict the server will report.
 */
/**
 * A layer row reduced to what a comparison should care about: an absent
 * config and an empty one are the same row, and key order is not a change.
 */
function normaliseRow(row: LayerModel | undefined): unknown {
  if (!row) return null;
  const config = row.config ?? {};
  const keys = Object.keys(config).sort();
  return {
    provider_id: row.provider_id || DEFAULT_LLM_PROVIDER_ID,
    model: row.model || '',
    config: keys.map((k) => [k, config[k]]),
  };
}

function nextRevision(saved: Project, current: number): number {
  return typeof saved.llm_config_revision === 'number' ? saved.llm_config_revision : current;
}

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
  reportDiscoveredModels: (connectionKey: string, models: LiveModel[], generation?: string) => void;
  /** Layer keys per entry id, for the in-use removal guard. */
  layersByProviderId: Record<string, string[]>;
  /** A user-facing reason the configuration cannot be saved yet, or null. */
  validationError: string | null;
  /**
   * Which tab owns `validationError`, so the tab that does NOT can say so
   * and offer the way across.
   *
   * The reported bug was this message appearing beside a dead button with no
   * sign it was about somewhere else: "Pick a default model" on the Providers
   * tab, which named neither the tab nor the reason. The default model now
   * lives on that tab, so the message is about a field in front of the user;
   * what is left genuinely belongs elsewhere and now says where.
   */
  validationTab: LLMConfigTab | null;
  /**
   * The project's stored configuration revision, as loaded or last written.
   * Sent with every write so a save made against a configuration that has
   * since moved is refused rather than applied over it.
   */
  configRevision: number;
  /** True once the project has a stored default pair to override. */
  hasStoredDefaultModel: boolean;
  /**
   * True while the per-layer tab cannot honestly write what it shows —
   * because the Providers tab has unsaved work the rows would be judged
   * against, or because a stored entry still supplies a model-scoped setting
   * only the combined save can remove. See the hook's own notes.
   */
  modelsTabBlocked: boolean;
  /** True while the Providers tab specifically has unsaved work. */
  providersTabDirty: boolean;
  /**
   * Entry ids whose credential write has not landed. The connection is
   * stored; its key is not — so it is not probed, not tested, and no layer
   * row is written against it.
   */
  credentialsPending: string[];
  /**
   * The layer rows AS STORED, so a connection test can name the entry the
   * server will resolve rather than the one the form selects.
   */
  savedLayerModels: Record<string, LayerModel>;
  /**
   * Bumped whenever a typed credential changes. A connection check carries
   * the value it started with, so a late answer from an abandoned draft can
   * be dropped instead of repopulating the pickers.
   */
  credentialGeneration: string;
  /** The shared live-model instance both tabs render from. */
  liveModels: UseLiveLayerModels;
  /** Writes layer_models alone — the per-layer tab's save. */
  saveModels: () => Promise<boolean>;
  savingModels: boolean;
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
  // Which layers hold a model that was CHOSEN while a credential draft was
  // in force for the connection it names.
  //
  // The only honest answer to "could this model have come from a key that
  // has now been discarded": it was picked while that key was typed.
  // Comparing against savedLayerModels cannot answer it — on a legacy
  // project nothing is stored, so every model looks unsaved, the pre-filled
  // default included, and typing a key and clearing it erased the very pair
  // this page exists to let someone confirm.
  const [pickedUnderDraft, setPickedUnderDraft] = useState<Record<string, boolean>>({});
  const [secrets, setSecrets] = useState<SecretEntryResponse[]>([]);
  const [savedIds, setSavedIds] = useState<string[]>([]);
  const [savedEntries, setSavedEntries] = useState<LLMProviderEntry[]>([]);
  const [savedGeneration, setSavedGeneration] = useState(0);
  const [savingModels, setSavingModels] = useState(false);
  const [configRevision, setConfigRevision] = useState(0);
  const [hasStoredDefaultModel, setHasStoredDefaultModel] = useState(false);
  // The rows and entries AS STORED, so the per-layer tab can tell what the
  // Providers tab has only drafted.
  const [savedLayerModels, setSavedLayerModels] = useState<Record<string, LayerModel>>({});
  const [entrySettingsStored, setEntrySettingsStored] = useState(false);
  // Entry ids whose credential write did not land.
  //
  // Separate from savedEntries, which must always say what the SERVER has.
  // Overloading that to mean "and its key is ready" came apart twice: a
  // key-only rotation that failed left the entries matching, so the
  // per-layer tab saved against a key the server never got; and reverting
  // the form after a failed host change made it match a deliberately stale
  // snapshot, re-enabling the probe that would send the old key to the newly
  // stored host. Readiness is its own fact and gates its own things.
  const [credentialsPending, setCredentialsPending] = useState<string[]>([]);
  // Bumped whenever a typed credential changes. A check in flight carries the
  // generation it started with: deleting the cached list on an edit does not
  // stop an answer already on its way, and that answer repopulated the same
  // connection key with what the abandoned draft could reach.
  const [credentialDraftGeneration, setCredentialDraftGeneration] = useState(0);
  const [discoveredModels, setDiscoveredModels] = useState<Record<string, LiveModel[]>>({});
  const generationRef = useRef('');
  const reportDiscoveredModels = useCallback(
    (connectionKey: string, models: LiveModel[], generation?: string) => {
      // An answer about a credential that is no longer in force is not an
      // answer about anything the user can save. Dropping the cached list
      // when the credential changed did not stop a request already in
      // flight, and that one landed afterwards and put it back.
      if (generation !== undefined && generation !== generationRef.current) return;
      setDiscoveredModels((prev) => ({ ...prev, [connectionKey]: models }));
    },
    [],
  );
  // ONE token for "the credential a list was fetched with".
  //
  // There are two counters behind it because the two events are watched by
  // different code: a typed draft moves on a keystroke, a stored credential
  // only on a save. A list is stale if EITHER moved, and stamping a request
  // with one of them let the other through — a check against the stored
  // connection, still in flight when its entry was removed and saved, was
  // stamped with the draft generation, which a removal with no typed key
  // does not move. Its late answer refilled the cache the save had just
  // evicted, for a credential the server had already cleared.
  const credentialGeneration = `${credentialDraftGeneration}:${savedGeneration}`;
  generationRef.current = credentialGeneration;
  // The same reason draftGenerationRef exists: save() is not rebuilt when
  // these move, so its closure copy is a previous save's. Both are read ONCE
  // at the top of a save, where they mean "what the server had, and what it
  // was already holding wrong, before this write".
  const savedIdsRef = useRef<string[]>([]);
  savedIdsRef.current = savedIds;
  const credentialsPendingRef = useRef<string[]>([]);
  credentialsPendingRef.current = credentialsPending;
  const layerModelsRef = useRef<Record<string, LayerModel>>({});
  layerModelsRef.current = layerModels;

  const loadOnce = useRef(false);
  useEffect(() => {
    if (loadOnce.current || !projectId) return;
    loadOnce.current = true;
    Promise.all([api.getProjectLLMConfig(projectId), api.listLLMProviders()])
      .then(([cfg, provs]) => {
        setProviders(provs);
        setSeeded(cfg.seeded);
        setConfigured(cfg.configured);
        setConfigRevision(cfg.revision ?? 0);
        // The STORED rows, not the seeded ones: a derived default pair has
        // not been reviewed, and an override written against it would be an
        // override of something nobody chose.
        //
        // `?? cfg.seeded` because seeded_layer_models is new: an older API
        // answers a rolling deployment with `seeded: true` and no per-half
        // breakdown, and reading the absent field as false called its
        // derived row stored — which is the reading that unblocks the
        // per-layer save before anyone has confirmed the default.
        const rowsAreSeeded = cfg.seeded_layer_models ?? cfg.seeded;
        setHasStoredDefaultModel(Boolean(!rowsAreSeeded && cfg.layer_models?.[DEFAULT_LAYER]));
        // Through the SAME transform the in-flight rows take, so the two are
        // comparable — the lesson savedEntries already learned. Raw, a
        // project whose entry carries a model-scoped setting looked edited
        // the moment it loaded, because materialiseEntrySettings had put that
        // setting on the form's row and not on this copy.
        setSavedLayerModels(
          rowsAreSeeded
            ? {}
            : materialiseEntrySettings(cfg.providers, cfg.layer_models || {}),
        );
        // Whether any stored ENTRY carries model-scoped settings. Only the
        // combined save can remove one — it is what strips the entry — so a
        // rows-only save cannot honour clearing the field that shows it.
        setEntrySettingsStored(
          (cfg.providers || []).some((e) => Object.keys(e.config || {}).some((k) => MODEL_SCOPED_KEYS.includes(k))),
        );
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
    // Connections whose typed credential changed, so a list discovered with
    // the previous draft can be retired.
    //
    // discoveredModels is keyed by the CONNECTION, which deliberately does
    // not include the credential — an entry keeps its identity when only its
    // key changes. The consequence is that a list discovered with a draft
    // key outlives the draft: clear the field and the per-layer tab unblocks
    // while the pickers still offer what that key could reach. Tying the
    // discovery to the draft's lifetime is the missing half of keying by
    // connection.
    const credentialDraftMoved: string[] = [];
    // The same ids as a set, for the rows that point at them. A draft that
    // MOVED at all invalidates a model picked under it, not only one that
    // was emptied: the list came from the key as it was, and the next key
    // may not serve what the last one did. The list itself is already
    // dropped on the same edit, so keeping the choice was the inconsistent
    // half.
    const draftMoved = new Set<string>();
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
      if (before.apiKey !== f.apiKey) {
        // The ENTRY, not the one connection the form happens to show.
        //
        // A discovery is filed per connection, and one entry can have been
        // checked against several: endpoint A, then B, then back to A. Only
        // evicting A's left B's list behind, filed under a connection the
        // new key has never been tried against, ready to be offered again
        // the moment the form returns to it.
        credentialDraftMoved.push(f.id);
        draftMoved.add(f.id);
      }
    }
    // And the forms that are GONE. The loop above walks the survivors, so a
    // card REMOVED — or an unsaved one renamed, which re-derives its id —
    // was never asked the question, though its draft is as discarded as a
    // cleared field. Recreating the same id and connection before saving
    // then offered what that discarded key could reach, and the removal
    // itself persists nothing, so no save was going to retire it either.
    for (const before of entryForms) {
      if (!before.apiKey) continue;
      if (next.some((f) => f.id === before.id)) continue;
      credentialDraftMoved.push(before.id);
      draftMoved.add(before.id);
    }

    setEntryForms(next);
    if (credentialDraftMoved.length > 0) {
      setCredentialDraftGeneration((n) => n + 1);
      setDiscoveredModels((prev) => dropDiscoveriesForEntries(prev, credentialDraftMoved));
    }
    if (repointed.size === 0 && endpointed.size === 0 && draftMoved.size === 0) return;
    setLayerModels((rows) => {
      const out: Record<string, LayerModel> = {};
      for (const [layer, row] of Object.entries(rows)) {
        const id = row.provider_id || DEFAULT_LLM_PROVIDER_ID;
        let edited = row;
        if (repointed.has(id) || endpointed.has(id)) edited = { ...edited, model: '' };
        // A model PICKED while this entry's previous key was in force,
        // cleared for the same reason a repointed entry's is: it was chosen
        // against something that no longer holds. Dropping the LIST alone
        // left the choice behind and the per-layer save enabled, so a model
        // only that key could reach could still be stored.
        //
        // Only what was picked under it. A model that was already there —
        // stored, or pre-filled from the legacy fields — was reachable
        // before any of this and is not a credential edit's business.
        if (draftMoved.has(id) && row.model && pickedUnderDraft[layer]) {
          edited = { ...edited, model: '' };
        }
        if (endpointed.has(id) && edited.config?.['wire_override']) {
          const config = { ...edited.config };
          delete config['wire_override'];
          edited = { ...edited, config };
        }
        out[layer] = edited;
      }
      return out;
    });
  }, [entryForms, pickedUnderDraft]);

  /**
   * Sets the per-layer rows, recording which choices were made while a
   * credential draft was in force.
   *
   * The recording is here because this is where a choice is MADE; asking the
   * question later, when a draft is discarded, means guessing from what the
   * row happens to hold.
   */
  const editLayerModels = useCallback((next: Record<string, LayerModel>) => {
    setPickedUnderDraft((prev) => {
      const out = { ...prev };
      for (const [layer, row] of Object.entries(next)) {
        // The whole pair decides whether this is a new CHOICE, for the same
        // reason the forget below compares both: a row moved to another
        // connection can land on the same model id, and that is a different
        // choice made against a different endpoint.
        const was = layerModels[layer];
        if (was?.model === row.model && was?.provider_id === row.provider_id) continue;
        const id = row.provider_id || DEFAULT_LLM_PROVIDER_ID;
        const draft = entryForms.find((f) => f.id === id)?.apiKey;
        out[layer] = Boolean(row.model) && Boolean(draft);
      }
      return out;
    });
    setLayerModels(next);
  }, [layerModels, entryForms]);

  /**
   * Forgets the draft provenance of the rows a write stored — and only of
   * those whose model is still the one that was written.
   *
   * Called after the write, where `written` is the payload and the ref is
   * the form as it stands, which the two can differ by: the save is awaited,
   * and the other tab is editable while it runs.
   */
  const forgetDraftChoicesWritten = useCallback((
    written: Record<string, LayerModel>,
    credentialSettled: (entryId: string) => boolean,
  ) => {
    // The whole pair, not the model alone: a layer switched to another
    // connection mid-save can land on the same model id, and comparing ids
    // called that a settled write — so a choice made with a draft key lost
    // its provenance and outlived the key.
    const settled = Object.entries(written)
      .filter(([layer, row]) => {
        const now = layerModelsRef.current[layer];
        if (now?.model !== row.model || now?.provider_id !== row.provider_id) return false;
        // And the CREDENTIAL it was picked under has to be stored too. A
        // configuration write can land while the credential write fails, and
        // forgetting on the row alone left a model picked under a key the
        // server has not got untracked — so replacing that key on the retry
        // no longer took the model with it, and the retry could store a
        // model the new key cannot reach.
        return credentialSettled(row.provider_id || DEFAULT_LLM_PROVIDER_ID);
      })
      .map(([layer]) => layer);
    if (settled.length === 0) return;
    setPickedUnderDraft((prev) => {
      const out = { ...prev };
      for (const layer of settled) delete out[layer];
      return out;
    });
  }, []);

  const entries = useMemo(() => entriesFrom(entryForms), [entryForms]);

  /**
   * True when a connection in the form differs from the one the server has.
   *
   * The per-layer tab writes `layer_models` ALONE, so a row it stores is
   * judged against the connections as STORED — not the ones on screen. Save
   * a row while the Providers tab holds an unsaved repoint and the server
   * accepts an Ollama model id against the stored Bedrock connection: every
   * layer inheriting the default then asks Bedrock for a model it does not
   * serve, which is the exact shape of the defect the server's repoint guard
   * refuses from the other direction. The guard cannot see this one, because
   * no connection is sent.
   *
   * Compared on the CONNECTION rather than the entry id, because an entry
   * keeps its id when its provider or endpoint change — that is what an id
   * is for.
   */
  const providersTabDirty = useMemo(() => {
    if (entries.length !== savedEntries.length) return true;
    const stored = new Map(savedEntries.map((e) => [e.id, connectionKeyFor(e)]));
    if (entries.some((e) => stored.get(e.id) !== connectionKeyFor(e))) return true;
    // The DEFAULT ROW is edited on that tab too, and the per-layer save sends
    // the whole map. Without this, changing the default model and typing a
    // new key, then saving an override on the other tab, put the drafted
    // default into service with the credential still unwritten.
    const draft = layerModels[DEFAULT_LAYER];
    const saved = savedLayerModels[DEFAULT_LAYER];
    return JSON.stringify(normaliseRow(draft)) !== JSON.stringify(normaliseRow(saved));
  }, [entries, savedEntries, layerModels, savedLayerModels]);

  /**
   * True while the per-layer tab cannot honestly write what it shows.
   *
   * Either the Providers tab has unsaved work the rows would be judged
   * against, or a stored ENTRY still carries a model-scoped setting: the
   * fields show it as the row's, and clearing one only deletes a row key, so
   * the entry would keep supplying it and the value would come back on
   * reload. Only the combined save strips the entry.
   */
  const modelsTabBlocked = providersTabDirty
    || entrySettingsStored
    || credentialsPending.length > 0
    // A credential TYPED but not yet saved counts too. Checking a
    // replacement key against an unchanged connection leaves nothing else
    // looking dirty — the connection matches, nothing is pending — while the
    // pickers offer what that key could reach. A row saved from them names a
    // model only the draft credential can access, and the server runs it
    // with the stored one.
    || entryForms.some((f) => Boolean(f.apiKey));

  // ONE instance, shared by both tabs. Two would each fetch their own lists,
  // neither would notice the other's save, and the token caps the default row
  // auto-filled would be invisible to an override created from it — the same
  // lesson the entries themselves taught when two hooks owned them.
  const liveModels = useLiveLayerModels({
    projectId, entries, savedEntries, savedGeneration, discoveredModels,
    credentialsPending,
    // A typed key leaves the connection identical, so only the form knows
    // the draft is still in force — and a discovery is a draft-time answer.
    draftCredentialIds: entryForms.filter((f) => f.apiKey).map((f) => f.id),
  });

  const layersByProviderId = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const [layer, row] of Object.entries(layerModels)) {
      const id = row.provider_id || DEFAULT_LLM_PROVIDER_ID;
      (out[id] ||= []).push(layer === DEFAULT_LAYER ? 'the default' : layer);
    }
    for (const list of Object.values(out)) list.sort();
    return out;
  }, [layerModels]);

  // Which tab each refusal belongs to. The entry-side messages and the
  // DEFAULT-model one are both the Providers tab's now, which is the point of
  // moving that pair there: the message asks for something in front of the
  // user instead of somewhere they were not told about.
  const validation = useMemo((): { error: string | null; tab: LLMConfigTab | null } => {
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
      return {
        error: slot
          ? 'Choose a provider for the default connection — it is what every layer uses unless it names another.'
          : 'One provider must be the default — it is what every layer uses unless it names another.',
        tab: 'providers',
      };
    }
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (dupes.length > 0) return { error: `Duplicate provider id: ${dupes.join(', ')}.`, tab: 'providers' };
    // Phrased as the NAME, which is the only half of this the user sees:
    // the id is derived from it and never shown, so naming an id they did
    // not type would be telling them about a field that is not on screen.
    const unnamed = entries.find((e) => !isValidLLMProviderId(e.id));
    if (unnamed) {
      return {
        error: 'Give every connection a name — it needs at least one letter or digit.',
        tab: 'providers',
      };
    }
    const noProvider = entryForms.find((f) => !f.provider);
    if (noProvider) {
      return { error: `Choose a provider for "${noProvider.label.trim() || noProvider.id}".`, tab: 'providers' };
    }

    const defaultRow = layerModels[DEFAULT_LAYER];
    // The Providers tab's, because that is where the default pair is
    // chosen — beside the connection it is chosen from.
    if (!defaultRow) {
      return {
        error: 'Pick a default model — it is what every layer without its own uses.',
        tab: 'providers',
      };
    }
    for (const [layer, row] of Object.entries(layerModels)) {
      const id = row.provider_id || DEFAULT_LLM_PROVIDER_ID;
      if (!ids.includes(id)) {
        return {
          error: `"${layer}" names provider "${id}", which this project does not have.`,
          tab: layer === DEFAULT_LAYER ? 'providers' : 'models',
        };
      }
      const entry = entries.find((e) => e.id === id);
      const endpoint = (row.config?.['endpoint_id'] || entry?.config?.['endpoint_id'] || '').trim();
      // An endpoint serves its own model, so it may legitimately carry none.
      if (!row.model && !endpoint) {
        return {
          error: `Pick a model for "${layer === DEFAULT_LAYER ? 'the default' : layer}".`,
          tab: layer === DEFAULT_LAYER ? 'providers' : 'models',
        };
      }
    }
    return { error: null, tab: null };
  }, [entries, entryForms, layerModels]);
  const validationError = validation.error;
  const validationTab = validation.tab;

  const save = useCallback(async (): Promise<boolean> => {
    if (!projectId || validationError) return false;
    // Before anything is written: the entries the server has, and the ones
    // whose stored credential it is holding wrong.
    const storedBefore = savedIdsRef.current;
    const pendingBefore = credentialsPendingRef.current;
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
      const saved = await api.updateProject(projectId, {
        llm_providers: entries,
        layer_models: layerModels,
        // Refused with a 409 when the configuration has moved since this
        // page loaded. Both saves write the whole layer_models map, so
        // without the pin a stale tab replaces an override it never saw.
        if_llm_config_revision: configRevision,
      });
      // EVERYTHING about the configuration is recorded here, the moment the
      // PUT succeeds and before the credentials go out.
      //
      // The credential is a separate write and it can fail — which is the
      // one failure this screen exists to recover from. Recording half of
      // this afterwards left the two tabs disagreeing about the same
      // project: the per-layer tab saw a stored default pair while the
      // Providers tab still called the configuration an unsaved seed, and
      // the form held a revision the server had already passed, so pressing
      // Save again got a 409 telling the user to reload — and the reload
      // threw away the credential that had not been written yet.
      //
      // The entry FORMS are not touched here: their typed key and their
      // isNew flag describe the credential, which is still pending.
      //
      // savedEntries and savedIds DO move here: they say what the server has,
      // and it now has these. What they must not also mean is "and its key
      // is ready" — credentialsPending carries that, and gates the probe and
      // the per-layer save on its own.
      setSavedIds(entries.map((e) => e.id));
      setSavedEntries(entries);
      setSavedLayerModels(layerModels);
      // The rows this write STORED are no longer draft-only choices —
      // whatever happens to the credentials below.
      //
      // Only those, and only where the row still holds what was written.
      // The Providers tab stays editable while a save is in flight, so a
      // model picked under a replacement credential meanwhile was never in
      // this payload; forgetting it wholesale left that choice untracked,
      // and clearing the key afterwards no longer took it with them.
      setSeeded(false);
      setConfigured(true);
      setConfigRevision(nextRevision(saved, configRevision));
      setHasStoredDefaultModel(Boolean(layerModels[DEFAULT_LAYER]));
      // The combined save is what strips the entries, so after it no entry
      // carries a model-scoped setting.
      setEntrySettingsStored(false);

      // One reconciliation of the form against what landed, not a success
      // path and a failure path.
      //
      // Four separate defects came out of having two: a connection saved
      // without a credential stayed `isNew`, so renaming it moved its id and
      // orphaned the layers pointing at it; a pending id for a provider the
      // user then removed blocked the per-layer tab until a reload, telling
      // them to retry a credential they could no longer enter; and when one
      // rotation landed while another failed, the one that landed kept
      // showing the old key's models. Each half knew something the other
      // did not. There is one pass now, it runs whatever happened, and only
      // the notification and the return value look at whether anything
      // failed.
      const writes = pendingCredentialWrites(entryForms);
      // Pending from the moment a write is in flight: a connection whose key
      // is in flight must not be probed, because the server would reach the
      // stored host with the credential it still holds.
      if (writes.length > 0) {
        setCredentialsPending((prev) => Array.from(new Set([...prev, ...writes.map((x) => x.id)])));
      }

      // allSettled, not all: one entry's failure is not another's.
      const results = await Promise.allSettled(
        writes.map(({ key, value }) => api.setSecret(projectId, key, value)),
      );
      const landed = new Set(writes.filter((_, i) => results[i].status === 'fulfilled').map((x) => x.id));
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
      const savedIdSet = new Set(entries.map((e) => e.id));

      // Every form the PUT persisted is saved now — which freezes its id,
      // and is true whether or not it had a credential to write.
      //
      // The DRAFT is a separate question, and it is answered about the write
      // this save actually made: the field is emptied only where the value
      // that landed is still the value in it. Every other draft is kept.
      //
      // The two were one question before, and the default was to clear: a
      // field holding a key this save never submitted — a newer one typed
      // over the one that landed, or a first one typed after the writes were
      // collected, both possible because the fields stay editable while the
      // save is in flight — was emptied along with the rest, discarding a
      // credential that nothing had stored.
      const written = new Map(writes.map(({ id, value }) => [id, value]));
      setEntryForms((prev) => prev.map((f) => {
        if (!savedIdSet.has(f.id)) return f;
        const frozen = { ...f, isNew: false };
        if (landed.has(f.id) && f.apiKey === written.get(f.id)) return { ...frozen, apiKey: '' };
        return frozen;
      }));

      // Pending is what the server is actually holding wrong: the key
      // landed, or the entry is gone, and either way there is nothing left
      // to retry.
      //
      // Computed, not folded into the setter, because the SAVE'S VERDICT is
      // this same set — see below — and the two must not be able to disagree.
      //
      // And only where the STORED connection still takes a credential. An
      // entry whose failed access-key write was followed by a switch to IAM
      // Role has nothing left to write: the form shows no credential input,
      // so "waiting for a credential" was a state the user could not leave,
      // and it blocks the per-layer save.
      const stillNeedsCredential = (id: string) => {
        const entry = entries.find((e) => e.id === id);
        if (!entry) return true;
        const meta = providers.find((p) => p.id === entry.provider);
        // Fail closed where the metadata is not loaded: this flag withholds
        // a probe that would otherwise reach the stored host with a
        // credential that does not belong to it.
        if (!meta) return true;
        return Boolean(credentialFieldFor(meta, entry.config?.['auth_method'] ?? ''));
      };
      const pendingAfter = Array.from(new Set([...pendingBefore, ...writes.map((x) => x.id)]))
        .filter((id) => !landed.has(id) && savedIdSet.has(id) && stillNeedsCredential(id));
      setCredentialsPending(pendingAfter);

      // The rows this write stored are no longer draft-only choices, for
      // every entry whose credential is settled too — which is only known
      // here, after the credential writes.
      forgetDraftChoicesWritten(layerModels, (id) => !pendingAfter.includes(id));

      // Every entry whose STORED CREDENTIAL this save changed. A model list
      // is an answer about a connection AND the credential it was reached
      // with, and the credential is the half that can change without the
      // connection's identity changing — so nothing else retires such a
      // list.
      //
      // Two things change it, and this was keyed on one. A rotation that
      // landed is the obvious one. A REMOVAL is the other: the server blanks
      // a removed entry's credential, and no secret write of ours succeeds,
      // so `landed` stayed empty — re-adding the same id and the same
      // connection without a new key then reused the list discovered with
      // the credential that removal destroyed, and the picker offered models
      // the recreated connection cannot reach.
      const credentialChanged = Array.from(new Set([
        ...landed,
        ...storedBefore.filter((id) => !savedIdSet.has(id)),
      ]));
      if (credentialChanged.length > 0) {
        setDiscoveredModels((prev) => dropDiscoveriesForEntries(prev, credentialChanged));
        setSavedGeneration((n) => n + 1);
      }

      // The "credentials saved" badge, refreshed whenever the secret store
      // actually moved — BEFORE the verdict, because a partial success moves
      // it too. Returning early on a failure left an entry whose key had
      // landed showing neither a typed key nor a stored-credential badge, so
      // its Check connection was disabled over a credential that was saved.
      //
      // Best-effort, and deliberately NOT part of whether the save
      // succeeded: listing secrets needs admin, while editing the
      // configuration does not. A member's valid save would otherwise be
      // reported as failed — and a wizard would refuse to advance past it —
      // because of a 403 on a metadata refresh that only feeds a badge.
      if (credentialChanged.length > 0) {
        try {
          setSecrets((await api.listSecrets(projectId)) || []);
        } catch {
          /* the "credentials saved" badge stays as it was */
        }
      }

      // The verdict is the STATE this save leaves, not the requests it
      // happened to make.
      //
      // Judged on `failed` alone, a retry that submitted nothing had nothing
      // to fail: an operator whose credential write failed, and who then
      // cleared the field before pressing Save again, was shown "Saved"
      // while that entry was still pending — the per-layer tab still
      // blocked, and nothing on screen to explain the contradiction. `failed`
      // stays in the condition because a write can fail for an entry the PUT
      // did not store, which leaves nothing pending to find.
      if (failed || pendingAfter.length > 0) {
        // The configuration IS saved; only a credential is not. Saying which
        // is the difference between "press Save again" and "everything you
        // typed is gone" — and the typed key is kept, so the retry is a
        // retry rather than a re-type.
        const detail = failed
          ? (failed.reason as Error).message
          : `${pendingAfter.join(', ')} ${pendingAfter.length === 1 ? 'has' : 'have'} no stored credential`;
        notifications.show({
          title: 'Configuration saved, credential not',
          message: `${detail} — the connection and models are stored. Type the credential beside the connection and press Save again.`,
          color: 'orange',
        });
        return false;
      }

      notifications.show({ title: 'Saved', message: 'LLM configuration updated', color: 'green' });
      // Last, and only here. Everything ABOVE records what the server now
      // holds, which a partial save must record too — but onSaved is not a
      // record, it is a consumer being told the save succeeded. Firing it
      // from the reconciliation told a wizard to advance on a save that
      // returned false, and the step it advanced past was holding the
      // credential draft the retry needs.
      onSaved?.(saved);
      return true;
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
      return false;
    } finally {
      setSaving(false);
    }
  }, [projectId, entries, entryForms, layerModels, providers, validationError,
    configRevision, forgetDraftChoicesWritten, onSaved]);

  /**
   * saveModels persists the per-layer rows and NOTHING else.
   *
   * Scoped deliberately: a layer row is the only half with a real dependency
   * — it names a provider entry, and the API refuses one the server does not
   * have — so this write must never be the thing that introduces a
   * connection. It also means the per-layer tab cannot repoint a connection
   * by accident, which is what the server's own repoint guard refuses.
   *
   * Refused before the request on a project with no STORED default pair:
   * an override of a pair nobody has saved is an override of nothing, and
   * the API requires a default row.
   */
  const saveModels = useCallback(async (): Promise<boolean> => {
    if (!projectId || validationError || !hasStoredDefaultModel) return false;
    // A row must never reach the server describing something the server does
    // not have, or carrying a value only the other save can remove. See
    // modelsTabBlocked.
    if (modelsTabBlocked) return false;
    setSavingModels(true);
    try {
      const saved = await api.updateProject(projectId, {
        layer_models: layerModels,
        if_llm_config_revision: configRevision,
      });
      setSavedGeneration((n) => n + 1);
      setConfigRevision(nextRevision(saved, configRevision));
      setSavedLayerModels(layerModels);
      // The rows this write STORED are no longer draft-only choices —
      // whatever happens to the credentials below.
      //
      // Only those, and only where the row still holds what was written.
      // The Providers tab stays editable while a save is in flight, so a
      // model picked under a replacement credential meanwhile was never in
      // this payload; forgetting it wholesale left that choice untracked,
      // and clearing the key afterwards no longer took it with them.
      // No credential writes of its own, so the pending set is whatever it
      // already was.
      forgetDraftChoicesWritten(
        layerModels, (id) => !credentialsPendingRef.current.includes(id),
      );
      notifications.show({ title: 'Saved', message: 'Per-layer models updated', color: 'green' });
      onSaved?.(saved);
      return true;
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
      return false;
    } finally {
      setSavingModels(false);
    }
  }, [projectId, layerModels, validationError, hasStoredDefaultModel, modelsTabBlocked,
    configRevision, forgetDraftChoicesWritten, onSaved]);

  return {
    loading, error, saving, seeded, configured, providers,
    entryForms, setEntryForms: editEntries, layerModels, setLayerModels: editLayerModels,
    secrets, savedIds, savedEntries, savedGeneration,
    discoveredModels, reportDiscoveredModels,
    layersByProviderId, validationError, validationTab, save, entries,
    configRevision, hasStoredDefaultModel, modelsTabBlocked, providersTabDirty,
    credentialsPending, savedLayerModels, credentialGeneration,
    liveModels, saveModels, savingModels,
  };
}
