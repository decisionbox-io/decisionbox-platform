// Pack-generation API client. Lives in the enterprise overlay
// because no community code references pack generation; the
// community dashboard ships zero pack-gen vocabulary.
//
// The wire shape mirrors the enterprise HTTP handler at
// /api/pack-gen/projects/{id}/(generate|regenerate-section).

// Pack-generation lifecycle states. The community dashboard treats
// non-"ready" states as opaque; the overlay (this file + the
// project-page + wizard overlays) is what gives them meaning.
export const PROJECT_STATE_PACK_GENERATION_PENDING = 'pack_generation_pending';
export const PROJECT_STATE_PACK_GENERATION = 'pack_generation';
export const PROJECT_STATE_PACK_GENERATION_DONE = 'pack_generation_done';

/** What an undo did. */
export interface PlaybookRevertResult {
  undid_revision: number;
  /** The forward revision the undo itself produced. */
  new_revision: number;
  /** Areas put back as they were, and areas taken out because the undone
   * revision had created them. */
  restored_ids?: string[];
  removed_ids?: string[];
}

export interface GeneratePackConfig {
  enabled: boolean;
  pack_name: string;
  pack_slug: string;
  description?: string;
}

export interface PackGenerateResult {
  run_id: string;
  // True when the response was returned before generation finished.
  // Dashboard polls project state for completion in this case.
  async: boolean;
  // Populated only when async=false (the handler currently always
  // returns async=true).
  pack_slug?: string;
  attempts?: number;
}

export interface PackRegenerateSectionResult {
  pack_slug: string;
  section: string;
  attempts: number;
}

// One risk category as the reviewer submits it. Mirrors the pack's own
// risk_taxonomy entry.
export interface RiskCategoryEdit {
  id: string;
  label: string;
  description?: string;
  weight: number;
}

// One area's risk configuration as the reviewer submits it.
//
// An entry applies WHOLE: both fields are written and a field the entry does
// not carry is CLEARED, the same way the taxonomy is sent whole. Which is why
// both fields are REQUIRED here rather than optional — an edit that changes
// only the mapping still has to carry the override it means to keep, and a
// type that let it be omitted would make losing one a typo away.
//
// `severity_weight` is `number | null` rather than optional for the same
// reason: 0 is not a legal weight, so "no override" needs a value of its own,
// and `undefined` is not it — JSON.stringify would drop the key and turn
// "clear it" into a field that never arrives.
export interface AreaRiskEdit {
  risk_categories: string[];
  severity_weight: number | null;
}

// The whole edit: the taxonomy sent whole, the areas keyed by id.
//
// Whole, because removing or reordering a category is a legitimate edit and a
// patch shape cannot express either. By id, because an area's position is not
// something the reviewer chose and an index would break the moment a section
// was regenerated beside this screen.
export interface PackRiskConfigEdit {
  risk_taxonomy?: RiskCategoryEdit[];
  areas?: Record<string, AreaRiskEdit>;
  // The fingerprint of the risk configuration this edit was composed
  // against, echoed back from the pack the screen loaded. The server refuses
  // the save with a 409 when it no longer matches.
  //
  // This is what stops a tab opened BEFORE someone else's save from
  // reverting it. Nothing on this screen is a patch: the taxonomy goes whole
  // and an area entry applies whole, so a reviewer who edits one weight on a
  // stale copy also re-sends every weight they can see, including the one
  // the other tab just changed. In-flight overlap is already handled by
  // freezing the editor until the newest read has applied; this covers the
  // part freezing cannot see, which is another client entirely.
  risk_config_hash?: string;
}

// withRiskConfigHash stamps an edit with the fingerprint of the configuration
// it is being composed against, and leaves an already-stamped edit alone.
//
// Called when the edit is first touched, NOT when it is saved, and the
// difference is a defect: a pending edit outlives a pack refresh. A reviewer
// changes category A, a colleague saves category B, the reviewer regenerates
// any section — `readPack` replaces the pack, the half-typed edit stays, and
// it still holds B's old weight because the taxonomy was seeded whole from the
// older pack. Stamping at save time would pair that stale body with the
// refreshed fingerprint: the server would find it current, accept it, and
// revert B. Stamping at first touch pairs the body with the configuration it
// was actually built on, so the save is refused and the reviewer reloads.
//
// It follows that a pack change during review invalidates a pending edit, and
// that is the intent — but it costs almost nothing in practice, because the
// fingerprint covers only the risk configuration. A regeneration that rewrites
// prompts or metadata does not move it, so the reviewer's own regenerations
// leave their pending edit alone; a regeneration that adds or drops an AREA
// does move it, and a pending edit naming the old area set is exactly what
// must not land.
//
// Absent only against an API older than this dashboard, which does not serve
// the field; sending nothing then is right, because the alternative is
// claiming to have read a fingerprint of "" and conflicting on every save.
// Here rather than in each caller so the two review surfaces cannot drift,
// which is the same reason PackRiskConfig itself is one component.
export function withRiskConfigHash(
  edit: PackRiskConfigEdit,
  hash?: string,
): PackRiskConfigEdit {
  if (edit.risk_config_hash) return edit;
  return hash ? { ...edit, risk_config_hash: hash } : edit;
}

export interface PackRiskConfigResult {
  pack_slug: string;
  // How many areas the edit actually touched, so the dashboard can say what
  // was saved rather than assuming.
  areas: number;
}

// Pack-generation state fields decoded onto Project alongside the
// community fields. Community's Project type doesn't carry these;
// callers cast as needed.
export interface PackGenProjectFields {
  generate_pack?: GeneratePackConfig;
  pack_gen_last_error?: string;
  pack_gen_request?: { run_id: string; requested_at: string };
  warehouse_packgen?: Record<string, WarehousePackGenState>;
}

// Per-datasource (secondary warehouse) pack-generation sub-states.
// Distinct from the project-level PROJECT_STATE_* strings: these live
// under warehouse_packgen.<id>.state and never on project.state, so a
// ready project can generate/edit/accept a secondary's pack without
// leaving ready.
export const WAREHOUSE_PACK_GEN_PENDING = 'pending';
export const WAREHOUSE_PACK_GEN_GENERATING = 'generating';
export const WAREHOUSE_PACK_GEN_DONE = 'done';
export const WAREHOUSE_PACK_GEN_ACCEPTED = 'accepted';

// WarehousePackGenState is one datasource's pack-gen lifecycle, keyed
// by normalised warehouse id under project.warehouse_packgen.
export interface WarehousePackGenState {
  state?: string;
  last_error?: string;
  generate?: GeneratePackConfig & { warehouse_id?: string };
  request?: { run_id: string; requested_at: string };
}

// Shared request helper — Next.js middleware proxies /api/* to the
// API server, so relative URLs work in both browser and SSR.
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    let body: { error?: string } = {};
    try { body = await res.json(); } catch { /* fall through */ }
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  const data = await res.json();
  return data.data as T;
}

export interface CreateDraftRequest {
  name: string;
  description?: string;
  llm: { provider: string; model: string; config?: Record<string, string> };
  pack_name: string;
  pack_slug: string;
  pack_description?: string;
}

export const packGenApi = {
  /** Returns the pack-gen-aware project view (community fields
   * PLUS generate_pack / pack_gen_last_error / pack_gen_request).
   * The community GET /api/v1/projects/{id} drops the pack-gen
   * fields because community's Project struct no longer carries
   * them — without this, polling during a running generation
   * would silently lose the recorded error string. */
  getProject: <T = unknown>(projectId: string) =>
    request<T>(`/api/pack-gen/projects/${projectId}`),
  /** Creates a pack-generation draft project — state =
   * pack_generation_pending, generate_pack populated. Community's
   * POST /api/v1/projects forces state to ready and ignores
   * generate_pack, so this dedicated plugin endpoint is the only
   * path for users to launch the wizard. */
  createDraft: (body: CreateDraftRequest) =>
    request<unknown>(
      `/api/pack-gen/projects`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  /** Triggers an async pack generation. Returns 202 + run_id; the
   * dashboard polls project state for completion. */
  generate: (projectId: string) =>
    request<PackGenerateResult>(
      `/api/pack-gen/projects/${projectId}/generate`,
      { method: 'POST' },
    ),
  /** Synchronously re-emits a single section of the project's draft
   * pack using user-supplied feedback. */
  regenerateSection: (projectId: string, body: { section: string; feedback: string }) =>
    request<PackRegenerateSectionResult>(
      `/api/pack-gen/projects/${projectId}/regenerate-section`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  /** Applies a reviewer's edit of the draft pack's risk configuration —
   * the taxonomy's weights and each area's risk-category mapping and
   * weight override.
   *
   * A direct edit rather than a feedback-driven regeneration, which is
   * what every other section of draft review is: "2.0 rather than 3.0"
   * is not a request for a different taxonomy, and re-rolling the
   * section would return a different one with the same objection.
   *
   * PUT, because the body is the configuration rather than a command and
   * sending it twice has the same effect as sending it once. A 400 means
   * the configuration is invalid and the message lists what. */
  setRiskConfig: (projectId: string, body: PackRiskConfigEdit) =>
    request<PackRiskConfigResult>(
      `/api/pack-gen/projects/${projectId}/risk-config`,
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  /** Undoes one recorded revision of an ACCEPTED Playbook: the areas that
   * revision touched are put back as they stood before it, recorded as a new
   * forward revision.
   *
   * Undo, not rewind — a log entry snapshots only the areas its revision
   * touched, so there is no "restore version N". 409 when a later revision
   * also changed one of the same areas (undo that one first), when the entry
   * has aged out of the bounded log, or when it has already been undone. */
  revertRevision: (projectId: string, body: { revision: number; datasource_id?: string }) =>
    request<PlaybookRevertResult>(
      `/api/pack-gen/projects/${projectId}/playbook/revert`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  /** Flips a project's lifecycle state from pack_generation_done to
   * ready. The community PUT /projects/{id} silently drops incoming
   * `state` writes, so this dedicated plugin endpoint is the only
   * legitimate path for the transition. Returns the updated project
   * doc. */
  accept: (projectId: string) =>
    request<unknown>(
      `/api/pack-gen/projects/${projectId}/accept`,
      { method: 'POST' },
    ),
  /** Cancels an in-flight pack-generation run. The endpoint signals
   * the in-process goroutine to abort (in-process goroutine + safety-
   * net are both runID-scoped, so the user-facing message is
   * consistently "cancelled by user"). Customers without admin
   * Mongo access can use this button to recover from stuck runs
   * (process kill, OOM); the runbook's mongosh procedure remains
   * the last-resort fallback for "API also unreachable" scenarios.
   * Returns the updated project doc (state =
   * pack_generation_pending, pack_gen_last_error = "cancelled by
   * user", pack_gen_request unset). */
  cancel: (projectId: string) =>
    request<unknown>(
      `/api/pack-gen/projects/${projectId}/cancel`,
      { method: 'POST' },
    ),

  // --- Per-datasource (secondary warehouse) pack generation ---
  // Same verbs, scoped to a warehouse id. These drive
  // warehouse_packgen.<id> and never move project.state, so a ready
  // project can generate / edit / accept a secondary's pack in place.
  // Poll getProject() (above) for the warehouse_packgen sub-state.

  /** Triggers an async pack generation for a SECONDARY datasource.
   * Unlike the project-level generate, the pack name / slug / hint are
   * supplied here (a secondary has no draft to read them from). */
  warehouseGenerate: (
    projectId: string,
    warehouseId: string,
    body: { pack_name: string; pack_slug: string; pack_description?: string },
  ) =>
    request<PackGenerateResult>(
      `/api/pack-gen/projects/${projectId}/warehouses/${encodeURIComponent(warehouseId)}/generate`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  /** Re-emits a single section of a secondary's draft pack. */
  warehouseRegenerateSection: (
    projectId: string,
    warehouseId: string,
    body: { section: string; feedback: string },
  ) =>
    request<PackRegenerateSectionResult>(
      `/api/pack-gen/projects/${projectId}/warehouses/${encodeURIComponent(warehouseId)}/regenerate-section`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  /** The same risk-configuration edit for a SECONDARY datasource's draft
   * pack. Gated on that datasource's own sub-state, never the project's. */
  warehouseSetRiskConfig: (projectId: string, warehouseId: string, body: PackRiskConfigEdit) =>
    request<PackRiskConfigResult>(
      `/api/pack-gen/projects/${projectId}/warehouses/${encodeURIComponent(warehouseId)}/risk-config`,
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  /** Seeds a secondary's per-warehouse discovery inputs from its pack
   * and flips its sub-state to accepted. project.state is untouched. */
  warehouseAccept: (projectId: string, warehouseId: string) =>
    request<unknown>(
      `/api/pack-gen/projects/${projectId}/warehouses/${encodeURIComponent(warehouseId)}/accept`,
      { method: 'POST' },
    ),
  /** Cancels an in-flight per-datasource pack-generation run. */
  warehouseCancel: (projectId: string, warehouseId: string) =>
    request<unknown>(
      `/api/pack-gen/projects/${projectId}/warehouses/${encodeURIComponent(warehouseId)}/cancel`,
      { method: 'POST' },
    ),
};
