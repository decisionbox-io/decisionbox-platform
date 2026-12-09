'use client';

/**
 * The live model list behind every layer-model picker, and the token-cap
 * prefill that goes with choosing one.
 *
 * Extracted from <LayerModelsPanel> because the DEFAULT pair is edited on the
 * Providers tab, beside the connection it is chosen from, while the per-layer
 * overrides are edited on their own tab. Two panels, one list: the cache, its
 * key, the save-generation guard and the "nothing honest to show for an
 * edited connection" rule are the parts of this screen with the longest
 * history of getting it wrong, and a second copy of them would drift.
 *
 * Models for an entry are loaded lazily and shared by every layer on it — the
 * same reason the agent builds one provider per entry rather than one per
 * layer.
 */

import { useEffect, useRef, useState } from 'react';
import { LLMProviderEntry, LayerModel, LiveModel, api } from '@/lib/api';
import { connectionKeyFor } from './LLMProvidersPanel';

/** The reserved row every layer without one of its own inherits. */
export const DEFAULT_LAYER = 'default';

/**
 * Whether a list holds anything the picker can offer.
 *
 * LiveModelCombobox shows only rows the upstream endpoint reported — `live`
 * or `both` — so a list of catalogue-only rows is an empty picker however
 * long it is. Judging those two the same is what lets a successful listing
 * replace a catalogue-only answer, and what keeps "Reload models" on offer
 * while there is still nothing to pick.
 */
export function hasUpstreamRows(models: LiveModel[] | null | undefined): boolean {
  return Boolean(models?.some((m) => m.source === 'live' || m.source === 'both'));
}

/**
 * The one layer whose CREDENTIAL chain differs from its entry's: it tries
 * the blurb secret first. Its model list therefore has to be fetched for
 * the layer, not the entry. The key matches the server's vocabulary.
 */
export const LAYER_TABLE_DESCRIPTIONS = 'table_descriptions';

/**
 * What a listing came back with: the models, the live_error the API returns
 * beside catalogue-only rows when upstream discovery failed, and — for a
 * request that failed outright — the failure itself.
 *
 * The last one is why this is a shape rather than a list. A background load
 * must swallow a failure to stay retryable; a caller that pressed a button
 * has to be told.
 */
export interface LiveListing {
  models: LiveModel[];
  liveError?: string;
  requestError?: string;
}

export interface UseLiveLayerModelsOptions {
  projectId: string;
  /** The project's provider entries, as currently edited. */
  entries: LLMProviderEntry[];
  /**
   * The entries AS STORED. The live-model endpoint answers about the
   * persisted connection, so this is what a fetched list describes — and
   * what its cache key has to be. Defaults to `entries` for a caller with
   * nothing unsaved.
   */
  savedEntries?: LLMProviderEntry[];
  /**
   * Incremented by the host on every successful save. Any cached model list
   * is dropped when it moves, because a credential-only save changes
   * nothing else visible from here.
   */
  savedGeneration?: number;
  /** Discovered model lists, keyed by connection — see connectionKeyFor. */
  discoveredModels?: Record<string, LiveModel[]>;
  /**
   * Entry ids with a credential typed into the form and not yet written.
   *
   * A discovery is a DRAFT-TIME answer, and this is half of knowing whether
   * the draft is still in force: the other half, an edited connection, is
   * visible from `entries` against `savedEntries`, but a typed key leaves
   * the connection identical and only the form knows about it.
   */
  draftCredentialIds?: string[];
  /**
   * Entry ids whose credential write has not landed. The server would reach
   * the stored host with the credential it still holds, which for a
   * connection that was just repointed is the previous one — so these are
   * not probed at all.
   */
  credentialsPending?: string[];
}

export interface UseLiveLayerModels {
  /** The models known for a layer's connection, or null when none are. */
  modelsFor: (entryId: string, layer?: string) => LiveModel[] | null;
  /** Whether offering a reload is worth it for this connection. */
  needsReload: (entryId: string, layer?: string) => boolean;
  /**
   * Fetches a layer's connection's list unless it has been asked for, and
   * returns the answer for a caller that also reports it — undefined where
   * nothing was asked, or where a save overtook the request.
   */
  loadModelsFor: (entryId: string, layer?: string) => Promise<LiveListing | undefined>;
  /** Drops what was loaded for a layer's connection and fetches it again. */
  reloadModelsFor: (entryId: string, layer?: string) => Promise<LiveListing | undefined>;
  /** True when the form has moved away from what the server has. */
  connectionUnsaved: (entryId: string) => boolean;
  /**
   * True when the server can be asked about this connection AS IT STANDS:
   * it has the connection, and it has the credential that belongs to it.
   *
   * One question, because there are three places that ask it — the automatic
   * model listing, the card's own Check connection, and the per-layer test —
   * and guarding them one at a time is how two of them ended up able to send
   * a repointed connection's previous credential to its new host. Any new
   * place that reaches the server about a connection should ask this.
   */
  connectionReady: (entryId: string) => boolean;
  /**
   * The identity of the connection an entry is STORED as, which is what a
   * fetched list describes. A panel keys its "reload when the connection
   * changes" effect on this rather than on the entry id, so editing a
   * connection re-loads its models instead of leaving the previous
   * provider's list on screen.
   */
  connectionKeyOf: (entryId: string) => string;
  /**
   * Sets a layer's model and prefills the token limits from what the
   * upstream endpoint actually REPORTED for it.
   */
  selectModel: (
    layerKey: string,
    row: LayerModel,
    model: string,
    live: LiveModel[] | null,
    apply: (next: LayerModel) => void,
  ) => void;
  /**
   * Treats what one layer auto-filled as another's own.
   *
   * A row created by copying the default row arrives carrying the caps this
   * hook filled in for the default's model. Without the handoff they look
   * operator-typed on the new row, so picking a different model for it left
   * the previous model's window behind as this one's override — a budget
   * nobody chose, on the layer whose whole point was to differ.
   */
  inheritAutofill: (layerKey: string, fromLayerKey: string) => void;
  /** Forgets what a layer auto-filled, for a row being removed. */
  forgetAutofill: (layerKey: string) => void;
  /**
   * Loads the lists for the entries a set of rows names, on mount and
   * whenever those connections change. Call it from the panel that owns the
   * rows: `connections` is the identity it should re-run on.
   */
  useAutoLoad: (entryIds: string[], connections: string, tableDescriptionsEntryId?: string) => void;
}

export function useLiveLayerModels({
  projectId, entries, savedEntries, savedGeneration = 0, discoveredModels, draftCredentialIds,
  credentialsPending,
}: UseLiveLayerModelsOptions): UseLiveLayerModels {
  const stored = savedEntries ?? entries;
  const [liveByEntry, setLiveByEntry] = useState<Record<string, LiveModel[] | null>>({});
  // Entries whose model list has been requested. A ref, not the state map:
  // several rows can ask for the same entry in one render pass, and reading
  // the state would see the value from before the batch.
  const requestedRef = useRef<Set<string>>(new Set());
  // Declared here, beside the request cache it guards, because
  // loadModelsFor reads it to drop a response a save has overtaken.
  const savedGenerationRef = useRef(savedGeneration);
  // What this hook auto-filled, per layer, so switching models refreshes a
  // value it put there and never one the operator typed.
  const autofilledRef = useRef<Record<string, { max_input_tokens?: string; max_output_tokens?: string }>>({});

  // connectionKey identifies the CONNECTION an entry currently describes, not
  // just its id. An entry keeps its id when its provider, endpoint or
  // credentials change — that is what an id is for — so caching the model
  // list against the id alone meant switching the default connection from
  // OpenAI to Claude kept offering OpenAI's models, even after saving.
  const connectionKey = (entryId: string) => {
    const e = stored.find((x) => x.id === entryId);
    return e ? connectionKeyFor(e) : entryId;
  };

  // The identity of what the FORM now describes, which is what a discovered
  // list is filed under. Not the same thing as connectionKey above: that one
  // identifies the stored connection, which is what the server answers about.
  const editedConnectionKey = (entryId: string) => {
    const e = entries.find((x) => x.id === entryId);
    return e ? connectionKeyFor(e) : entryId;
  };

  // True when the form has moved away from what the server has. A list
  // fetched now would describe the STORED connection, so there is nothing
  // honest to show for an edited one until it is saved.
  const connectionUnsaved = (entryId: string) => {
    const edited = entries.find((x) => x.id === entryId);
    const persisted = stored.find((x) => x.id === entryId);
    if (!edited) return false;
    if (!persisted) return true;
    return connectionKeyFor(edited) !== connectionKeyFor(persisted);
  };

  // See UseLiveLayerModels.connectionReady.
  const connectionReady = (entryId: string) =>
    !connectionUnsaved(entryId) && !credentialsPending?.includes(entryId);

  /**
   * Whether this entry is still being drafted — its connection, its
   * credential, or both.
   *
   * What makes a DISCOVERY the better answer: it was taken against the form,
   * and the form is what the server has not got. Once the connection and the
   * credential are both what the server holds, the server's own probe is the
   * better answer, because it runs the real credential chain. Preferring the
   * discovery past that point hid models the saved connection can call and
   * offered ones it cannot: an edited connection checked WITHOUT a typed key
   * reaches the endpoint as whatever the form says and no credential, which
   * is not what a run will do.
   */
  const draftInForce = (entryId: string) =>
    connectionUnsaved(entryId)
    || Boolean(draftCredentialIds?.includes(entryId))
    || Boolean(credentialsPending?.includes(entryId));

  /**
   * Table descriptions resolve a different CREDENTIAL from every other
   * layer on the same entry: blurb-llm-credentials (and BLURB_LLM_API_KEY)
   * before the entry's own. So the models reachable for that layer are not
   * necessarily the entry's, and listing by entry alone could offer models
   * indexing cannot reach, or hide ones it can. The endpoint takes a layer
   * for exactly this; every other layer still shares one entry-wide list.
   */
  const listsByLayer = (layer: string) => layer === LAYER_TABLE_DESCRIPTIONS;

  const cacheKeyFor = (entryId: string, layer: string) =>
    (listsByLayer(layer) ? `${layer}\u0002` : '') + connectionKey(entryId);

  /**
   * Lists the models the SERVER can reach for an entry, caching the answer.
   *
   * Returns it as well, so a caller that also has something to say about it
   * — the Providers card reports the live_error beside the connection — does
   * not have to ask the same endpoint a second time. It asked separately
   * before, and filed its answer as a draft DISCOVERY: once discoveries
   * stopped outranking the stored cache, a manual check on a saved
   * connection updated nothing the picker reads.
   */
  const loadModelsFor = async (
    entryId: string, layer = DEFAULT_LAYER,
  ): Promise<LiveListing | undefined> => {
    // An empty projectId is the instance a panel creates only because hook
    // order has to stay stable while the HOST owns the real one. There is
    // nothing to load for it, and asking would be a request against no
    // project at all.
    if (!projectId) return undefined;
    // The server can only answer about a connection it has, with the
    // credential that belongs to it. See connectionReady.
    if (!connectionReady(entryId)) return undefined;
    const key = cacheKeyFor(entryId, layer);
    if (requestedRef.current.has(key)) return undefined;
    requestedRef.current.add(key);
    // The generation this request belongs to. A save does not change the
    // cache key — the credential is not part of the connection's identity —
    // so the refresh a save triggers races the request already in flight
    // against the OLD credential, and that one landing last overwrote the
    // refreshed list, or its error, with the answer the save replaced.
    const generation = savedGenerationRef.current;
    try {
      // Both, for the table-description layer: provider_id names the entry
      // the row points at NOW (the server would otherwise resolve the
      // persisted assignment and answer about the previous one), while
      // layer keeps the blurb-first credential chain that makes this
      // listing different from the entry's.
      const body = listsByLayer(layer) ? { layer, provider_id: entryId } : { provider_id: entryId };
      const resp = await api.listLiveLLMModelsForProvider(projectId, body);
      if (savedGenerationRef.current !== generation) return undefined;
      setLiveByEntry((prev) => ({ ...prev, [key]: resp.models }));
      return { models: resp.models, liveError: resp.live_error };
    } catch (e: unknown) {
      // A failure is not a verdict for the session. An entry the user has
      // just added is not on the server yet, so this 404s — and leaving it
      // marked as requested meant the picker stayed empty even after the
      // connection was saved and working. Forgetting it lets the next
      // attempt (a save, a re-pick, or Reload) try again.
      //
      // Emptying the list is skipped for a request a save has overtaken:
      // the old credential's failure is not this connection's answer.
      requestedRef.current.delete(key);
      if (savedGenerationRef.current !== generation) return undefined;
      setLiveByEntry((prev) => ({ ...prev, [key]: [] }));
      // Swallowed for the BACKGROUND load — a 404 for an entry the server
      // does not have yet is not a verdict — but handed back to a caller
      // that asked on purpose. Returning nothing let the card report a
      // failed check as a successful one with no models, and the credentials
      // panel advanced past a connection that had not answered.
      return { models: [], requestError: e instanceof Error ? e.message : String(e) };
    }
  };

  /** Drops what was loaded for a layer's connection and fetches it again. */
  const reloadModelsFor = async (entryId: string, layer = DEFAULT_LAYER) => {
    requestedRef.current.delete(cacheKeyFor(entryId, layer));
    return loadModelsFor(entryId, layer);
  };

  /**
   * The models known for a layer's connection.
   *
   * For an EDITED connection the server has nothing to say — it would
   * answer about the stored one — so the only honest source is what the
   * Providers tab discovered with the credential in its own form. Without
   * that, changing a provider cleared the model (it belongs to the old
   * one), left no list to pick from, and blocked the save that needs a
   * model: a dead end reachable from a two-click edit.
   *
   * Looked up by the connection the form now describes, so an entry edited
   * AGAIN since the check misses rather than being offered the previous
   * connection's models.
   */
  const modelsFor = (entryId: string, layer = DEFAULT_LAYER) => {
    if (connectionUnsaved(entryId)) return discoveredModels?.[editedConnectionKey(entryId)] ?? null;
    const fetched = liveByEntry[cacheKeyFor(entryId, layer)] ?? null;
    // A list the check discovered for THIS connection wins over one fetched
    // for it earlier, because the check is the newer answer — and for a
    // replacement credential it is the only correct one. Typing a new key
    // without touching the connection leaves it saved, so the fetched list
    // still described what the OLD key could reach; a key with narrower
    // access showed models the project could no longer use, and a broader
    // one hid models it now could.
    //
    // Keyed by the connection either way, so a list discovered before an
    // edit is not offered after it.
    //
    // Not for a layer that lists under its OWN credential. The check runs
    // the entry's chain, and table descriptions resolve
    // blurb-llm-credentials first — so a check on the default card would
    // otherwise answer for a layer it has not authenticated as, and let a
    // model be saved that schema indexing cannot reach.
    if (listsByLayer(layer)) return fetched;
    if (!draftInForce(entryId)) return fetched;
    const discovered = discoveredModels?.[editedConnectionKey(entryId)];
    // Preferred only while it has something the picker can actually offer.
    //
    // LiveModelCombobox shows only rows the upstream endpoint reported —
    // `live` or `both` — so a discovery of catalogue-only rows renders as an
    // empty picker, and counting it as an answer meant a later successful
    // listing could not replace it. Empty and catalogue-only are the same
    // thing from here: no models to choose from.
    if (discovered && hasUpstreamRows(discovered)) return discovered;
    return fetched;
  };

  /**
   * Whether a reload is worth offering: an empty picker, OR a list the
   * server could only fill from the catalogue because live discovery
   * failed. The combobox filters catalogue-only rows out, so without this
   * a transient upstream failure left an empty picker that looked
   * deliberately empty.
   */
  // One question: is there anything here to choose from. Not "and was there
  // an error", because the error belongs to the FETCHED list while what is
  // on screen may be a discovery — so a reload was offered beside a good
  // list, and succeeding stored a list modelsFor does not return, which made
  // the control vanish without the models changing.
  const needsReload = (entryId: string, layer = DEFAULT_LAYER) =>
    !hasUpstreamRows(modelsFor(entryId, layer));

  /**
   * selectModel sets a layer's model and prefills the token limits from what
   * the upstream endpoint actually REPORTED for it (never a catalogue
   * estimate).
   *
   * Without it an uncatalogued gateway model's real window is recorded
   * nowhere: the row carries no override, and everything downstream budgets
   * against the global fallback — so a model advertising 8K is handed
   * prompts sized for a much larger one. The single-model editor has always
   * done this; the per-layer rows have to as well.
   */
  const selectModel = (
    layerKey: string,
    row: LayerModel,
    model: string,
    live: LiveModel[] | null,
    apply: (next: LayerModel) => void,
  ) => {
    const config: Record<string, string> = { ...(row.config || {}) };
    const chosen = (live ?? []).find((m) => m.id === model);
    const filled = autofilledRef.current[layerKey] ?? {};
    const next: { max_input_tokens?: string; max_output_tokens?: string } = {};

    const reported = (m: LiveModel | undefined, key: 'max_input_tokens' | 'max_output_tokens') => {
      const v = key === 'max_input_tokens' ? m?.live_max_input_tokens : m?.live_max_output_tokens;
      return (v ?? 0) > 0 ? String(v) : undefined;
    };

    (['max_input_tokens', 'max_output_tokens'] as const).forEach((key) => {
      const current = (config[key] ?? '').trim();
      // Only what this hook RECORDED filling counts as ours. Treating "it
      // equals what the current model reports" as ours too looked like a
      // way to recognise our own value across a reload, but it cannot tell
      // that apart from an operator who pinned the limit to the number the
      // model reports — which is the obvious thing to type. They then
      // switched model and watched their 8192 become 200000, or vanish.
      // A stale limit left behind is visible in the field and editable; a
      // budget silently rewritten is not.
      const ours = current !== '' && current === filled[key];
      if (current !== '' && !ours) return; // typed by the operator — left alone
      const detected = reported(chosen, key);
      if (detected !== undefined) {
        config[key] = detected;
        next[key] = detected;
      } else if (ours) {
        // The new model reports nothing: clear OUR stale value rather than
        // leave the previous model's window as this one's override.
        delete config[key];
      }
    });

    autofilledRef.current[layerKey] = next;
    apply({ ...row, model, config: Object.keys(config).length > 0 ? config : undefined });
  };

  const inheritAutofill = (layerKey: string, fromLayerKey: string) => {
    autofilledRef.current[layerKey] = { ...(autofilledRef.current[fromLayerKey] ?? {}) };
  };

  const forgetAutofill = (layerKey: string) => {
    delete autofilledRef.current[layerKey];
  };

  // A save is the one event that can change what the server would answer
  // without changing the connection key: a credential-only save leaves the
  // provider and config untouched, so a list discovered with the old key —
  // or the live_error from a bad one — would survive the fix with no way
  // back but a page reload.
  //
  // The host tells us a save happened. Sniffing the saved entries for a
  // change cannot: equal content is exactly what a credential-only save
  // produces, and a new array identity is what any parent re-render
  // produces.
  if (savedGenerationRef.current !== savedGeneration) {
    savedGenerationRef.current = savedGeneration;
    requestedRef.current.clear();
    // The CACHED answers go too, not just the markers that say they were
    // asked for. Clearing only the markers left the previous credential's
    // list on screen until the new probe landed, so a model it cannot
    // access could be picked in between.
    setLiveByEntry({});
  }

  /**
   * The entries a panel's rows already name have to be loaded when the tab
   * OPENS, not only when a selection changes. Without this the live picker
   * on a saved project stayed empty: nothing had changed, so nothing
   * loaded, and a project on the default entry alone had no other selection
   * to make.
   */
  const useAutoLoad = (
    entryIds: string[],
    connections: string,
    tableDescriptionsEntryId?: string,
  ) => {
    useEffect(() => {
      for (const id of entryIds) {
        if (id) void loadModelsFor(id);
      }
      // Table descriptions resolve their own credential, so their list is
      // fetched separately — and only when that layer has a row to show.
      if (tableDescriptionsEntryId) {
        void loadModelsFor(tableDescriptionsEntryId, LAYER_TABLE_DESCRIPTIONS);
      }
      // loadModelsFor guards against repeats through requestedRef, so the
      // only dependencies are which entries are selected and what they
      // point at.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [connections, projectId, savedGeneration, tableDescriptionsEntryId]);
  };

  return {
    modelsFor, needsReload, loadModelsFor, reloadModelsFor,
    connectionUnsaved, connectionReady, connectionKeyOf: connectionKey, selectModel,
    inheritAutofill, forgetAutofill, useAutoLoad,
  };
}

export default useLiveLayerModels;
