// All API calls use relative paths (/api/v1/...) — Next.js rewrites
// proxy them to the backend API server-side. No direct browser-to-API calls.
const API_BASE = '';

/**
 * ApiError is thrown by `request()` for every non-2xx response. The
 * `code` field carries the machine-readable error identifier the
 * backend sets (e.g. "embedding_not_configured", "context_overflow")
 * so callers can branch on condition without parsing message text.
 *
 * `details` is the upstream-sanitised explanation; surface it in a
 * "what happened" expander, not as the primary message.
 *
 * Callers that do `catch (err) { console.log(err.message) }` keep
 * working — ApiError extends Error and preserves the message field.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: string;

  constructor(message: string, status: number, code?: string, details?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * The body the API sends with every non-2xx response
 * (`services/api/internal/handler/response.go`), and the only fields
 * `request()` reads off one. `data` rides along because a 2xx and a non-2xx
 * come back through the same decode.
 *
 * Exported so anything else that has to produce this shape — the `/api/*`
 * proxy answers a failure of its own in it, see `lib/proxyError.ts` — is held
 * to the same declaration the decoder below reads, rather than its own copy.
 */
export interface ApiResponseBody {
  data?: unknown;
  error?: string;
  code?: string;
  details?: string;
}

/**
 * Machine-readable error codes the API returns on /ask. Keep this
 * union in sync with the constants exported from
 * services/api/internal/handler/response.go — the two pieces of code
 * cross the network, and the dashboard pattern-matches against the
 * exact strings.
 */
export type AskErrorCode =
  | 'embedding_not_configured'
  | 'llm_not_configured'
  | 'context_overflow'
  | 'llm_upstream'
  | 'llm_synthesis_failed'
  // Not from the API: the `/api/*` proxy's own code for "no answer came back"
  // (lib/proxyError.ts). Listed because Ask must not answer it with the
  // generic "try again" — see the switch below.
  | 'proxy_upstream_unreachable';

/**
 * Maps an /ask error (typed ApiError or unknown) to the user-facing
 * sentence rendered in the chat transcript. Centralised here so:
 *
 *   1. The Ask page, any future "explain to me" toast, and the
 *      sessions list can render consistent copy.
 *   2. Adding a new typed code is a one-line change in the switch.
 *
 * Returns the generic "could not answer" string for any non-ApiError,
 * any ApiError without a recognised `code`, and any new code the
 * backend ships before this switch knows about it — surfacing raw
 * backend `message` text in those cases would leak provider internals
 * and break the consistent-copy contract above.
 */
export function askErrorMessage(err: unknown): string {
  const generic = 'Sorry, I could not answer this question. Try again, or start a new chat.';
  if (!(err instanceof ApiError)) {
    return generic;
  }
  switch (err.code as AskErrorCode | undefined) {
    case 'embedding_not_configured':
      return "This project has no embedding provider configured. Add one under project settings → Embedding to enable Ask.";
    case 'llm_not_configured':
      return "This project has no LLM provider configured. Add one under project settings → LLM to enable Ask.";
    case 'context_overflow':
      return "This conversation has grown past the model's context window. Start a new chat, or switch to a model with a wider context window.";
    case 'llm_upstream':
      // Per the ApiError doc, `details` is surfaced in a secondary
      // "what happened" expander, never inlined in the primary
      // sentence — otherwise a leaky upstream message becomes part
      // of the headline copy. Callers that want to render the
      // detail can read err.details directly off the ApiError.
      return 'The LLM provider rejected the request. Try again in a moment; if it keeps happening, check your provider credentials and quota.';
    case 'llm_synthesis_failed':
      return 'The LLM provider failed to answer this question. Try again, or start a new chat.';
    case 'proxy_upstream_unreachable':
      // The one code here the API never sends: the proxy could not get an
      // answer at all. It must not fall through to the generic copy, which
      // says to try again — Ask records the turn in the session before it
      // answers, so a lost response plus a retry is a duplicated question.
      //
      // It points at the saved history rather than the transcript on screen:
      // ChatPanel appends a failed turn locally and refreshes nothing, so what
      // the user is looking at reads identically whether the write landed or
      // not. Only the stored conversation can answer that.
      return 'The dashboard got no answer from the DecisionBox API, so this question may still have been recorded. Reopen this conversation from Ask history once the connection is back, rather than asking again now.';
    default:
      return generic;
  }
}

// A 401 response means this request is no longer authenticated — the session
// (or its bearer) has expired or been revoked. The dashboard middleware is the
// single authority on where an unauthenticated user should go (a login page, an
// SSO handshake, …), so rather than surfacing a 401 as a generic error that
// pages render as an empty "…not found" state, we hand the decision back to it:
// reload the current navigation so the middleware re-gates it and redirects.
//
// A `fetch`/XHR cannot itself redirect the browser, so this is the only way an
// in-page request that expires mid-session gets the user back to sign-in.
// Guarded so that: concurrent 401s (a page issues several loads at once) trigger
// at most one reload; and a request that keeps 401ing after a reload (e.g. an
// unauthenticated backend the middleware still serves) does not loop forever —
// after REAUTH_MIN_INTERVAL_MS the caller's normal error path runs instead. The
// guard is cleared on any successful response so a later expiry re-triggers.
let reauthInFlight = false;
const REAUTH_GUARD_KEY = 'dbx:reauth-at';
const REAUTH_MIN_INTERVAL_MS = 10_000;

// Navigation seam. Re-running the current navigation is what re-gates the
// request through the middleware. It lives on this object (not inlined) only so
// unit tests can observe it: jsdom's `window.location` is non-configurable and
// its methods throw "Not implemented", so it cannot be spied directly.
export const _reauth = {
  navigate(): void {
    window.location.reload();
  },
};

function handleUnauthorized(): boolean {
  if (typeof window === 'undefined') return false; // SSR / non-browser: let the caller throw
  if (reauthInFlight) return true; // a reload is already scheduled this page-load
  let lastReauthAt = 0;
  let storageOk = true;
  try {
    lastReauthAt = Number(window.sessionStorage.getItem(REAUTH_GUARD_KEY)) || 0;
  } catch {
    storageOk = false;
  }
  if (Date.now() - lastReauthAt < REAUTH_MIN_INTERVAL_MS) return false; // just reloaded → don't loop
  // Persist the guard BEFORE navigating. `reauthInFlight` is lost across the
  // reload, so the cross-reload loop guard depends entirely on this timestamp.
  // If storage is unavailable (private mode / sandboxed iframe) we cannot
  // prevent a reload loop, so we do NOT navigate — fall through to the caller's
  // normal error path instead of risking an infinite reload.
  try {
    window.sessionStorage.setItem(REAUTH_GUARD_KEY, String(Date.now()));
  } catch {
    storageOk = false;
  }
  if (!storageOk) return false;
  reauthInFlight = true;
  _reauth.navigate();
  return true;
}

function clearReauthGuard(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(REAUTH_GUARD_KEY);
  } catch {
    // ignore
  }
}

// Test seam: resets the in-memory reauth flag + storage guard between cases.
// In production `reauthInFlight` is intentionally never reset (a scheduled
// reload unloads the page, discarding the module), so this exists only so unit
// tests don't leak the flag across cases. Underscore-prefixed to mark it
// non-runtime, mirroring oidc-refresh's `_clearInFlightRefreshesForTests`.
export function _resetReauthGuardForTests(): void {
  reauthInFlight = false;
  clearReauthGuard();
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const url = `${API_BASE}${path}`;

  const headers: Record<string, string> = {};
  // Only set Content-Type for requests with a body
  if (options?.body) {
    headers['Content-Type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      headers: { ...headers, ...options?.headers as Record<string, string> },
    });
  } catch (err) {
    throw new ApiError(
      `Cannot connect to DecisionBox API at ${API_BASE}. ` +
      `Make sure the API is running (make dev-api or docker compose up). ` +
      `Original error: ${(err as Error).message}`,
      0,
    );
  }

  // Some paths (Next.js proxy 502, misconfigured upstream returning
  // HTML 200, network blip) return non-JSON bodies. Guard against
  // res.json() throwing on either branch so the caller always sees a
  // meaningful ApiError instead of a silent `undefined` success or a
  // raw SyntaxError.
  let json: ApiResponseBody = {};
  let parseFailed = false;
  try {
    json = await res.json();
  } catch {
    parseFailed = true;
  }

  if (res.status === 401 && handleUnauthorized()) {
    // Re-authentication navigation scheduled; the page is unloading. Return a
    // never-settling promise so callers don't briefly render a data error
    // (e.g. "Project not found") in the moment before the reload takes effect.
    return new Promise<never>(() => {});
  }

  if (!res.ok) {
    throw new ApiError(
      json.error || `API error: ${res.status}`,
      res.status,
      json.code,
      json.details,
    );
  }

  // A successful response means we're authenticated again — reset the re-auth
  // loop guard so a later expiry can trigger a fresh handoff.
  clearReauthGuard();

  // 2xx with an unparseable body is treated as a server error rather
  // than returning `undefined` to the caller. Surfacing this loudly
  // makes the actual failure mode (misconfigured proxy / non-JSON
  // upstream) discoverable instead of producing mystery null derefs.
  if (parseFailed) {
    throw new ApiError(
      `API error: ${res.status} returned a non-JSON body`,
      res.status,
    );
  }

  return json.data as T;
}

// --- Types ---

export interface Domain {
  id: string;
  categories: Category[];
}

export interface Category {
  id: string;
  name: string;
  description: string;
}

export interface AnalysisArea {
  id: string;
  name: string;
  description: string;
  keywords: string[];
  is_base: boolean;
  priority: number;
}

// --- Domain Pack Types ---

export interface DomainPack {
  id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  author: string;
  source_url: string;
  is_published: boolean;
  categories: PackCategory[];
  // The business-risk categories this pack's domain has, with what a finding
  // in each is worth. Absent on a pack that declares none, which is every
  // pack written before the configuration existed.
  risk_taxonomy?: RiskCategory[];
  // A fingerprint of the risk configuration above and of every area's
  // `risk_categories` / `severity_weight` — nothing else. Served on read so a
  // client editing those numbers can send back the version it was looking at,
  // and have a write built on a copy that has since gone stale refused rather
  // than land on top of the newer one.
  //
  // Absent against an API that does not serve it, which is different from an
  // empty configuration: that still has a fingerprint.
  risk_config_hash?: string;
  prompts: PackPrompts;
  analysis_areas: PackAnalysisAreas;
  profile_schema: PackProfileSchema;
  // Revision history, server-owned: the server strips both from a PUT body
  // and applies the bump itself, so a client round-tripping a pack through a
  // form cannot wipe the log. Absent on a pack that has never been edited.
  revision?: number;
  revisions?: PackRevision[];
  created_at: string;
  updated_at: string;
}

// PackRevision is one entry in a Playbook's change log.
export interface PackRevision {
  revision: number;
  // 'user' for a direct edit, 'ask_session' for an approved proposal from a
  // conversation (which also carries session_id / proposal_id).
  origin: string;
  actor_sub?: string;
  session_id?: string;
  proposal_id?: string;
  summary?: string;
  area_ids?: string[];
  before?: PackAnalysisArea[];
  created_at: string;
}

export interface PackCategory {
  id: string;
  name: string;
  description: string;
}

export interface PackPrompts {
  base: {
    base_context: string;
    exploration: string;
    recommendations: string;
  };
  categories: Record<string, { exploration_context?: string }>;
}

export interface PackAnalysisArea {
  id: string;
  name: string;
  description: string;
  keywords: string[];
  priority: number;
  // Which risk categories a finding in this area belongs to, and the weight
  // for this area alone. See AnalysisAreaConfig, which is where they land
  // once a project is created from the pack.
  risk_categories?: string[];
  severity_weight?: number;
  prompt: string;
}

export interface PackAnalysisAreas {
  base: PackAnalysisArea[];
  categories: Record<string, PackAnalysisArea[]>;
}

export interface PackProfileSchema {
  base: Record<string, unknown>;
  categories: Record<string, Record<string, unknown>>;
}

export interface PortableDomainPack {
  format: string;
  format_version: number;
  pack: DomainPack;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  domain: string;
  category: string;
  // Advanced RBAC (#321): org scope + role-based access control. Empty
  // allowed_roles = open to all roles; editing is enterprise-only.
  org_id?: string;
  allowed_roles?: string[];
  warehouse: WarehouseConfig;
  // Full set of datasources on a multi-warehouse project; empty/absent on a
  // legacy single-warehouse project (use `warehouse` then).
  warehouses?: WarehouseConfig[];
  // Id of the primary datasource. May be empty/unset — resolvePrimaryDatasourceId
  // mirrors the backend's fallback (first warehouse, or the reserved default for
  // a legacy project). Index runs are stamped under the resolved id.
  primary_warehouse_id?: string;
  // llm / blurb_llm are the LEGACY single-provider fields. Since per-layer
  // models (#407) they are the dual-write mirror of the default and
  // table-description layers, kept so an agent or background worker
  // image older than the API still reads a truthful
  // single-provider setup. Read them for display only; the live values are
  // llm_providers + layer_models (GET /projects/{id}/llm/config).
  llm: LLMConfig;
  embedding: EmbeddingConfig;
  blurb_llm?: BlurbLLMConfig;
  // The project's named LLM provider entries and the (entry, model) pair each
  // layer uses. Absent on a project that has never been configured.
  llm_providers?: LLMProviderEntry[];
  layer_models?: Record<string, LayerModel>;
  llm_config_version?: number;
  /**
   * The configuration revision. Server-owned: a body that carries it is
   * ignored, so round-tripping a project through a PUT cannot assert a
   * revision and defeat the guard.
   */
  llm_config_revision?: number;
  /**
   * Write-only precondition on `llm_providers` / `layer_models`: the write
   * applies only while the project is still at this revision, and is
   * refused with a 409 otherwise. Never returned.
   */
  if_llm_config_revision?: number;
  // Read-time flag: this project has not been configured for per-layer models
  // and must be sent to settings before it can run. Always false on a managed
  // deployment, which has no AI configuration surface.
  llm_config_required?: boolean;
  profile: Record<string, unknown>;
  // Output language for narrative fields (insight names/descriptions,
  // recommendation titles, /ask answers). Empty = legacy project,
  // treated as "English" by the agent and API. Allowed values are the
  // human-readable names rendered into prompt {{LANGUAGE}} substitutions
  // — e.g. "English", "Turkish", "German".
  language?: string;
  // Project lifecycle state. Empty = legacy project, treated as
  // "ready". Plugins may decode additional state strings via their
  // own model types — the community dashboard treats unknown values
  // as opaque.
  state?: string;
  status: string;
  // Latest-discovery-run summary, derived server-side at read time
  // (List/Get) from the discovery_runs collection — not stored on the
  // project. The homepage project cards render run state from these:
  //   last_run_status      — "" | "pending" | "running" | "completed"
  //                          | "failed" | "cancelled". Empty = the
  //                          project has never started a run.
  //   last_run_at          — when the most recent run started; the card
  //                          counts elapsed time up from this while it
  //                          is running.
  //   last_run_completed_at — when it finished; null while still
  //                          running (or never completed). Drives the
  //                          "Completed <timestamp>" label.
  last_run_status: string;
  last_run_at: string | null;
  last_run_completed_at?: string | null;
  // Schema-indexing lifecycle: "", "pending_indexing", "indexing", "ready", "failed".
  // Empty string = pre-migration (no index ever built).
  schema_index_status?: string;
  schema_index_error?: string;
  schema_index_updated_at?: string;
  // Per-project toggle for the LLM-native verifier + refuter pipeline.
  // Undefined → use deployment default (true). False → orchestrator
  // skips Phase 4.5/5.5 and stamps every doc with
  // combined: "validation_disabled". The validation panel reads the
  // *current* value of this field (not a snapshot from discovery time)
  // when deciding whether to show "Run validation" or "Disabled".
  validation_enabled?: boolean;
  // Undefined → default (true). Controls the analysis picker's smart
  // budget-overflow handling (dedup + "also examined" breadcrumb + tighter
  // re-compaction instead of dropping the lowest-scored steps). Only affects
  // runs whose evidence exceeds the model-window budget, so it is inert on
  // large-window models.
  smart_overflow_enabled?: boolean;
  // Undefined → off (opt-in). Model-agnostic "Enable reasoning": treats the
  // configured model as reasoning-capable for every provider — extra
  // window-budgeted exploration output headroom so a long hidden
  // chain-of-thought doesn't truncate the action, plus a reasoning hint on the
  // request (providers that wire native thinking act on it; others ignore it).
  reasoning_enabled?: boolean;
  // Undefined → default (true). Controls the discovery clarifying-questions
  // loop: after a run, the agent asks the analyst about anything it was
  // uncertain about, and the answers feed the next run. False opts the project
  // out (no questions generated).
  clarifying_questions_enabled?: boolean;
  // Undefined → default (true). Controls the end-of-run reflection / Discovery
  // Ledger phase: after a run, the agent consolidates it into a persistent
  // per-project ledger so the next run builds on it. False opts the project out.
  reflection_enabled?: boolean;
  // Undefined → default (true). Controls the LLM-generated suggested starter
  // questions shown on insight / recommendation pages ("Ask about this"). Makes
  // an automatic LLM call on page entry, so users can opt out in Settings.
  ask_suggestions_enabled?: boolean;
  /** Prompt caching for providers that implement it. Undefined means "not set
   *  on the project" — resolve through the legacy llm.config.prompt_cache
   *  entry and then to on, the way the server does. */
  prompt_cache_enabled?: boolean;
  // Which validation verdicts make an insight eligible for recommendation
  // generation. Undefined / empty → default {confirmed, supported} (the
  // historical filter). Selectable values: confirmed, supported, partial,
  // unverifiable, rejected. Insights whose validation never ran stay eligible
  // fail-open regardless.
  recommendation_verdicts?: string[];
  created_at: string;
  updated_at: string;
  category_weights?: Record<string, number>;
}

// Project lifecycle constants. Mirrors the Go-side
// models.ProjectState* constants; keep in sync when states are
// added or renamed.
export const PROJECT_STATE_READY = 'ready';

export interface BlurbLLMConfig {
  provider: string;
  model: string;
  config?: Record<string, string>;
}

export interface SchemaIndexProgress {
  phase: string; // "listing_tables" | "describing_tables" | "embedding"
  tables_total: number;
  tables_done: number;
  started_at?: string;
  updated_at?: string;
  error_message?: string;
  input_tokens?: number;
  output_tokens?: number;
}

export interface SchemaIndexStatus {
  status: string; // "", "pending_indexing", "indexing", "ready", "failed", "cancelled", "needs_reindex"
  error?: string;
  updated_at?: string;
  progress?: SchemaIndexProgress;
}

// SchemaCacheInfo is the wire shape for GET /schema-index/cache-info,
// rendered in Settings → Advanced next to the Clear button.
export interface SchemaCacheInfo {
  cached: boolean;
  last_cached_at?: string; // RFC 3339; empty when cached=false
}

// EmbeddingLiveModel is one row from the embedding live-list endpoint.
// Mirrors LiveModel (LLM) but with dimensions instead of wire — that's
// the dimension badge the dashboard renders in the picker, and the
// field that actually matters for Qdrant collection compatibility.
export interface EmbeddingLiveModel {
  id: string;
  display_name: string;
  dimensions: number;
  lifecycle?: string;
  source: 'catalog' | 'live' | 'both';
}

export interface EmbeddingLiveModelsResponse {
  models: EmbeddingLiveModel[];
  live_error?: string;
}

export interface SchemaIndexLogLine {
  run_id: string;
  line: string;
  created_at: string;
}

// SchemaIndexRun is one durable per-(datasource × run) result record from
// GET /schema-index/runs — stamped by the agent on completion (ready or
// failed), never reset. Backs the Data Warehouse panel's index-run history and
// the project-page per-datasource status roll-up.
// objectNoun returns the human noun for a run's indexed object kind, so every
// surface (project-page roll-up, settings history) labels the count the same
// way. The `kind` field IS the noun — "tables" today, generic so a new object
// kind slots in without a code change; empty falls back to a neutral "objects".
export function objectNoun(kind: string | undefined): string {
  const k = (kind || '').trim();
  return k || 'objects';
}

export interface SchemaIndexRun {
  datasource_id: string;
  datasource_name?: string;
  run_id: string;
  kind: string; // "tables" today
  objects_indexed: number;
  blurbs_generated: number;
  status: string; // "ready" | "failed"
  error?: string;
  phase_durations?: Record<string, number>; // phase name → milliseconds
  tokens_in?: number;
  tokens_out?: number;
  started_at?: string;
  finished_at?: string;
}

export interface EmbeddingConfig {
  provider: string;
  model: string;
  /** Per-provider non-credential settings (auth_method, role_arn, …). */
  config?: Record<string, string>;
}

// SchemaEditorColumn is one column of an indexed table in the schema editor.
export interface SchemaEditorColumn {
  name: string;
  type: string;
  nullable: boolean;
  category?: string; // primary_key, time, metric, dimension
}

// SchemaEditorTable is one indexed table as shown in the schema editor —
// structure from the Mongo schema cache joined with the blurb + keywords from
// Qdrant. `has_blurb` is false when the table has no blurb point yet.
export interface SchemaEditorTable {
  table: string; // qualified name, e.g. "dbo.orders"
  row_count: number;
  columns: SchemaEditorColumn[];
  key_columns?: string[];
  metrics?: string[];
  dimensions?: string[];
  blurb: string;
  keywords?: string[];
  has_blurb: boolean;
  blurb_model?: string;
  embedding_model?: string;
}

export interface SchemaEditorTablesResponse {
  tables: SchemaEditorTable[];
  total: number;
  truncated: boolean;
  datasource_id: string;
}

// SchemaEdit is one recorded manual change in the audit trail. Manual edits are
// ephemeral (wiped by the next re-index) — this record is what survives so a
// user can review + re-apply what they changed.
export interface SchemaEdit {
  id?: string;
  project_id: string;
  datasource_id: string;
  table: string;
  action: string; // blurb_edit | keywords_edit | columns_edit | table_delete
  before?: string;
  after?: string;
  actor?: string;
  at: string;
}

export interface SchemaEditsResponse {
  edits: SchemaEdit[];
  // Manual edits since the latest indexing run — the number a re-index OR a
  // Clear schema cache will discard, because both re-discover the schema from
  // the warehouse (edits are ephemeral). Covers every edit type: blurb,
  // keywords, column removal, and table delete.
  since_last_index: number;
  datasource_id?: string;
}

// UpdateSchemaTableInput carries only the fields being changed. `columns` is the
// set to KEEP (removal only — the backend intersects it by name with the
// existing columns, so a fabricated column can't be injected).
export interface UpdateSchemaTableInput {
  blurb?: string;
  keywords?: string[];
  columns?: SchemaEditorColumn[];
}

// DEFAULT_WAREHOUSE_ID mirrors the Go models.DefaultWarehouseID — the reserved
// id of the primary/legacy single datasource. The backend forces the legacy
// singular `warehouse` to this id (EffectiveWarehouses), so its index runs are
// always stamped under it. Keep in sync with the backend constant.
export const DEFAULT_WAREHOUSE_ID = 'default';

export interface WarehouseConfig {
  // Stable datasource id; empty on a legacy single-warehouse project (the
  // backend normalizes it to DEFAULT_WAREHOUSE_ID). Used by
  // resolvePrimaryDatasourceId to locate a project's primary datasource.
  id?: string;
  provider: string;
  project_id: string;
  datasets: string[];
  location: string;
  filter_field: string;
  filter_value: string;
  config?: Record<string, string>; // provider-specific: workgroup, database, region, cluster_id, etc.
}

export interface LLMConfig {
  provider: string;
  model: string;
  config?: Record<string, string>; // provider-specific: project_id, location, host, etc.
}

// resolvePrimaryDatasourceId returns the datasource id the agent stamps the
// project's primary index runs under. It mirrors the Go models.PrimaryWarehouse
// resolution exactly so the dashboard queries the right run history:
//   - legacy single-warehouse project (no `warehouses`): always the reserved
//     default, since the backend forces the legacy singular warehouse to it;
//   - multi-warehouse with a primary id matching a warehouse: that warehouse's
//     id (empty → default);
//   - otherwise: the first warehouse's id (empty → default) — the backend's
//     fallback when the primary id is unset or unknown.
export function resolvePrimaryDatasourceId(project: Project): string {
  const whs = project.warehouses;
  if (!whs || whs.length === 0) return DEFAULT_WAREHOUSE_ID;
  const norm = (id?: string) => id || DEFAULT_WAREHOUSE_ID;
  if (project.primary_warehouse_id) {
    const match = whs.find((w) => norm(w.id) === project.primary_warehouse_id);
    if (match) return norm(match.id);
  }
  return norm(whs[0].id);
}

export interface DiscoveryResult {
  id: string;
  project_id: string;
  domain: string;
  category: string;
  run_type: string;
  areas_requested: string[];
  discovery_date: string;
  total_steps: number;
  duration: number;
  insights: Insight[];
  recommendations: Recommendation[];
  summary: Summary;
  // Logs are no longer embedded — fetch them from the dedicated endpoints
  // when needed (each has its own GET under /api/v1/discoveries/{id}/...).
  // The previous embedded arrays hit the 16MB BSON document limit on long
  // runs and killed the discovery save.
  created_at: string;
}

export interface Insight {
  id: string;
  analysis_area: string;
  name: string;
  description: string;
  // Markdown rendition of `description`, rendered formatted on the detail
  // view. `description` stays plain text. Absent on unformatted/legacy insights.
  description_md?: string;
  severity: string;
  affected_count: number;
  risk_score: number;
  confidence: number;
  metrics: Record<string, unknown>;
  indicators: string[];
  target_segment: string;
  source_steps?: number[];
  /** Outside web pages among the cited steps, derived by the agent. */
  external_sources?: WebSource[];
  validation?: InsightValidation;
  // The derived grade. Absent on a document written before the scorer
  // existed, which is what marks `confidence` above as legacy.
  evidence_scoring?: Scoring;
  discovered_at: string;
  // Set when Phase 9 judged this insight a restatement of another: the id it
  // restates, and the similarity that decided it. Absent on everything written
  // before the mark existed, and on everything judged distinct — so absence
  // means "not a restatement", never "unknown".
  //
  // Mirrored onto this embedded copy because these pages read it rather than
  // the standalone collection the API filters.
  duplicate_of?: string;
  similarity_score?: number;
}

// --- Derived scoring -------------------------------------------------------

// Scoring is the derived grade an insight or recommendation carries. Its
// ABSENCE (`evidence_scoring` undefined) is the legacy marker: a document
// written before the scorer existed, whose `confidence` is still the analysis
// model's own number.
//
// Every field a reader needs about a specific document is here, which is what
// lets the breakdown render against an API older than the agent that scored
// it: only the cutoff line comes from /api/v1/scoring/engines.
export interface Scoring {
  confidence_band?: ConfidenceBand;
  confidence_base?: number;
  confidence_score?: number;
  // The engine's own words for why the score is what it is. Rendered verbatim
  // — the dashboard does not re-phrase it.
  confidence_reason?: string;
  confidence_docks?: ConfidenceDock[];

  // The severity axis. ABSENT on a document an earlier engine version scored
  // on the confidence axis alone, which is why every field here is optional
  // even on a document that carries a `scoring` block: a reader has to be able
  // to tell "never graded" from "graded low", and `severity_band` being
  // undefined is how.
  magnitude_score?: number;
  severity_band?: SeverityBand;
  severity_score?: number;
  severity_driver?: SeverityDriver;
  // The engine's own sentence for the band, rendered verbatim for the reason
  // confidence_reason is.
  severity_reason?: string;
  area_weight?: number;
  weight_source?: { kind?: string; category?: string };

  // The priority rollup over the two axes. Absent together with the severity
  // half, because there is nothing to roll up without it.
  priority_tier?: PriorityTier;
  priority_score?: number;

  risk_flags?: string[];
  engine_version: number;
}

// SeverityDriver is what a reader is shown beside a severity band.
//
// Two figure slots, and both are load-bearing. `figure` is what banded the
// magnitude; `amount` is the money at stake, which is present whether or not
// it banded anything — amount bands are a per-business threshold and ship
// unconfigured, so the usual case is a share-banded magnitude beside a
// grounded amount. They name the same figure once amount bands are set.
export interface SeverityDriver {
  kind: SeverityDriverKind;
  // False only for 'baseline': no figure this engine would use could be
  // found, so the magnitude is the area baseline and the label reads "not
  // quantified". It is NOT a low magnitude.
  quantified: boolean;
  figure?: SeverityFigure;
  amount?: SeverityFigure;
}

export interface SeverityFigure {
  figure_id?: string;
  // The figure as the insight's own prose renders it, so the number beside the
  // band is character-for-character the number in the sentence.
  display?: string;
  value?: number;
  unit?: string;
  currency?: string;
  // What the platform concluded about this figure's own arithmetic. Always
  // 'holds' on a figure the engine would use; rendered from the document
  // rather than asserted here.
  verdict?: string;
}

export type SeverityBand = 'high' | 'medium' | 'low';
export type SeverityDriverKind = 'amount' | 'share' | 'baseline';
export type PriorityTier = 'critical' | 'investigate' | 'high' | 'low';

// ConfidenceDock is one deduction the base took. `amount` is the positive
// magnitude charged: base minus the sum of the amounts always equals the final
// score exactly, including when a cap or the floor trimmed one of them.
export interface ConfidenceDock {
  code: string;
  label: string;
  amount: number;
}

export type ConfidenceBand =
  | 'high'
  | 'medium'
  | 'low'
  | 'not_confirmed'
  | 'unverifiable';

// ScoringEngines is GET /api/v1/scoring/engines — the calibration per engine
// version, so no cutoff is duplicated here as a TypeScript constant. A
// document whose engine_version is absent from `engines` was scored by a newer
// agent than this API; its breakdown renders without the cutoff line.
export interface ScoringEngines {
  current_version: number;
  engines: ScoringEngine[];
}

export interface ScoringEngine {
  version: number;
  confidence: {
    bases: Record<string, number>;
    default: number;
    cutoffs: { high: number; medium: number };
    floor: number;
    docks: {
      code: string;
      label: string;
      max: number;
      cap?: number;
      shared_cap_with?: string;
    }[];
  };
  // OPTIONAL, and not because the current API omits them.
  //
  // An API from before the severity axis shipped serves engine version 1 with
  // a `confidence` object and nothing else -- and version 1 is the version
  // this build's own documents carry, so a lookup by version MATCHES it and
  // hands back an engine with no severity calibration at all. Typing these as
  // required made that a crash on the detail page rather than a missing line.
  severity?: {
    // Ships EMPTY, and the empty array is the information: an absolute money
    // cutoff is a property of a business rather than of the engine, so a
    // grounded amount is shown as the money at stake while the band comes
    // from the share.
    amount_bands: { at: number; band: SeverityBand }[];
    share_bands: { at: number; band: SeverityBand }[];
    magnitudes: { high: number; medium: number; low: number };
    baseline: number;
    cutoffs: { high: number; medium: number };
    default_weight: number;
    // The range a configured severity weight must fall in, (0, max_weight],
    // and the cross-cutting risk category ids every pack may map an area to.
    // Served rather than duplicated here: the editor that enforces them and
    // the validator that rejects a violation on save have to agree. Optional
    // for the same reason the block around them is — an API older than this
    // build serves a severity calibration without them.
    max_weight?: number;
    global_risk_categories?: string[];
  };
  priority?: {
    tiers: { tier: PriorityTier; weight: number; priority: number }[];
    trusted_confidence_bands: string[];
    matrix: { severity: SeverityBand; confidence: 'trusted' | 'untrusted'; tier: PriorityTier }[];
    severity_coeff: number;
    confidence_coeff: number;
  };
}

// Status values come from the seven-status taxonomy plus the legacy
// values older docs may still carry. The dashboard sorts / filters
// on `combined` (the canonical field on new docs); the older
// `status` field is only meaningful on legacy docs.
export type ValidationStatus =
  | "confirmed"
  | "supported"
  | "rejected"
  | "partial"
  | "unverifiable"
  | "validation_disabled"
  | "skipped_budget_cap"
  | "skipped_duplicate"
  // Legacy values:
  | "adjusted"
  | "unverified"
  | "error"
  | "";

export type ValidationDocKind = "insight" | "recommendation";

export type ValidationAgentMode = "verifier" | "refuter";

export interface ClaimEvidence {
  kind: "step_row" | "warehouse_query" | "none" | "";
  step_id?: number;
  query_sql?: string;
  row?: Record<string, unknown>;
  additional_rows?: number;
}

export interface ClaimVerdict {
  claim_text: string;
  claim_kind: string;
  is_headline: boolean;
  status: ValidationStatus;
  reasoning: string;
  evidence: ClaimEvidence;
}

export interface StructuredVerdict {
  doc_id: string;
  doc_kind: ValidationDocKind;
  mode: ValidationAgentMode;
  claims_considered: string[];
  claim_verdicts: ClaimVerdict[];
  overall: ValidationStatus;
  overall_reason: string;
  lookups_used: number;
  queries_issued: number;
  step_reads_used: number;
  llm_tokens_in: number;
  llm_tokens_out: number;
  duration_millis: number;
}

export interface InsightValidation {
  // --- legacy fields ---
  status?: string;
  verified_count?: number;
  original_count?: number;
  query?: string;
  reasoning?: string;
  validated_at?: string;
  input_tokens?: number;
  output_tokens?: number;
  // --- new fields ---
  // warehouse_id is the datasource this doc was verified against
  // (multi-warehouse); empty on single-warehouse projects.
  warehouse_id?: string;
  verifier?: StructuredVerdict;
  refuter?: StructuredVerdict;
  combined?: ValidationStatus;
  refuter_disabled?: boolean;
}

export interface Recommendation {
  id: string;
  category: string;
  title: string;
  description: string;
  // Markdown rendition of `description`. `description` stays plain text.
  // Absent on unformatted/legacy recommendations.
  description_md?: string;
  priority: number;
  target_segment: string;
  segment_size: number;
  expected_impact: { metric: string; estimated_improvement: string; reasoning: string };
  actions: string[];
  related_insight_ids?: string[];
  confidence: number;
  // Inherited from the insights this recommendation cites — the highest of
  // them. Absent on a legacy document and on one whose citations resolved to
  // nothing scored.
  severity?: string;
  validation?: InsightValidation;
  evidence_scoring?: Scoring;

  // See Insight.duplicate_of.
  duplicate_of?: string;
  similarity_score?: number;
}

export interface Summary {
  text: string;
  key_findings: string[];
  top_recommendations: string[];
  total_insights: number;
  total_recommendations: number;
  queries_executed: number;
  errors?: string[];
}

export interface ExplorationStep {
  step: number;
  timestamp: string;
  action: string;
  thinking: string;
  query_purpose: string;
  query: string;
  row_count: number;
  execution_time_ms: number;
  error: string;
  fixed: boolean;
  // warehouse_id is the datasource this step's query ran against on a
  // multi-warehouse project (empty/absent on a single-warehouse project).
  warehouse_id?: string;
  // Set on an outside-world step (action web_search / web_fetch): what was
  // asked of the web and the pages that came back. Never the project's data.
  web_input?: string;
  web_sources?: WebSource[];
}

/** An outside web page a finding or answer rests on (enterprise web tools). */
export interface WebSource {
  url: string;
  title?: string;
  fetched_at: string;
}

export interface AnalysisLogStep {
  area_id: string;
  area_name: string;
  run_at: string;
  relevant_queries: number;
  query_results_chars?: number;
  selected_steps?: SelectedStep[];
  dropped_steps?: DroppedAnalysisStep[];
  tokens_in: number;
  tokens_out: number;
  duration_ms: number;
  insight_count: number;
  error: string;
}

export interface SelectedStep {
  step: number;
  score: number;
  source: string; // "vector" | "exact_match"
}

export interface DroppedAnalysisStep {
  step: number;
  score: number;
  reason: string; // "below_min_score" | "over_budget"
}

// Manual-validation job — one queued / running / completed
// run-validation request. Mirrors services/api/models/validation_job.go.
// Status lifecycle: pending → running → completed | failed | cancelled.
export type ValidationJobStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ValidationJobStep = 'verifier' | 'refuter' | 'combining';

export interface ValidationJob {
  id: string;
  project_id: string;
  discovery_id: string;
  doc_kind: ValidationDocKind;
  doc_id: string;
  status: ValidationJobStatus;
  step?: ValidationJobStep;
  error?: string;
  attempt: number;
  requested_by?: string;
  worker_id?: string;
  enqueued_at: string;
  claimed_at?: string;
  started_at?: string;
  heartbeat_at?: string;
  completed_at?: string;
  cancelled_at?: string;
  run_id?: string;
}

export interface ValidationLogEntry {
  insight_id: string;
  analysis_area: string;
  claimed_count: number;
  verified_count: number;
  status: string;
  reasoning: string;
  query: string;
  validated_at: string;
  // --- new fields ---
  // warehouse_id is the datasource this doc was verified against
  // (multi-warehouse); empty on single-warehouse projects.
  warehouse_id?: string;
  doc_kind?: ValidationDocKind;
  verifier?: StructuredVerdict;
  refuter?: StructuredVerdict;
  combined?: ValidationStatus;
  refuter_disabled?: boolean;
}

export interface ProjectStatus {
  project_id: string;
  run?: DiscoveryRunStatus;
  last_discovery?: {
    date: string;
    insights_count: number;
    total_steps: number;
  };
}

export interface ProjectPrompts {
  exploration: string;
  recommendations: string;
  base_context: string;
  analysis_areas: Record<string, AnalysisAreaConfig>;
  // The risk categories this project's pack declared, snapshotted at
  // creation. Absent for a project whose pack declares none, which still
  // leaves the engine's cross-cutting ids usable.
  risk_taxonomy?: RiskCategory[];
}

// RiskCategory is one business-risk category: what it is called, and what a
// finding in it is worth relative to one in an unweighted area.
export interface RiskCategory {
  id: string;
  label: string;
  description?: string;
  // Absent means the engine default. A weight of 0 is not legal, which is why
  // absent and zero can share a representation here.
  weight?: number;
}

export interface AnalysisAreaConfig {
  name: string;
  description: string;
  keywords: string[];
  prompt: string;
  is_base: boolean;
  is_custom: boolean;
  priority: number;
  enabled: boolean;
  // Which risk categories a finding in this area belongs to: they decide the
  // area's severity weight (the largest of theirs) and the risk flags its
  // insights carry.
  risk_categories?: string[];
  // The weight for this area alone, overriding its categories'. Undefined is
  // "no override" — the field is cleared into undefined rather than 0, which
  // is not a legal weight.
  severity_weight?: number;
}

/**
 * enabledAnalysisAreas turns a project's playbook into the areas a discovery
 * run can be asked for.
 *
 * It reads the PROJECT's own areas (`GET /projects/{id}/prompts`), not its
 * domain pack's (`GET /domains/{d}/categories/{c}/areas`). The pack seeds these
 * once, at project creation, and the two diverge from then on — that divergence
 * is what the playbook is for. It is where a custom area is added, an area is
 * switched off and a custom one is deleted, none of which the pack knows about.
 *
 * Only the enabled entries, because that is exactly the set a run can execute:
 * the agent builds its list from this same place and drops everything switched
 * off, so an area offered here that is off would start a run that analyses
 * nothing.
 *
 * Sorted by priority, then id — the Playbook page's own order, with the id as a
 * tiebreaker so areas sharing a priority (a seeded pack area and a custom one
 * can collide) still list the same way every time.
 *
 * `prompts` is nullable because the endpoint answers `null` for a project whose
 * prompts were never seeded.
 */
export function enabledAnalysisAreas(prompts: ProjectPrompts | null): { id: string; name: string }[] {
  const areas = prompts?.analysis_areas;
  if (!areas) return [];
  return Object.entries(areas)
    .filter(([, a]) => a.enabled)
    .sort(([idA, a], [idB, b]) => a.priority - b.priority || idA.localeCompare(idB))
    // An area's name is a free-text field on the Playbook page and can be
    // saved blank; the id is what keeps the checkbox from rendering unlabelled.
    .map(([id, a]) => ({ id, name: a.name || id }));
}

export interface ProviderMeta {
  id: string;
  name: string;
  description: string;
  /** Short SQL dialect label (warehouse providers only), e.g. "BigQuery Standard SQL", "T-SQL". */
  dialect?: string;
  /**
   * How a warehouse provider organises what can be queried: "entities" for
   * tables of rows, "cube" for metrics broken down by dimensions. Absent
   * means "entities" — what every provider was before the capability
   * descriptor existed, so a provider that does not declare one keeps
   * working unchanged.
   *
   * Read it rather than inferring the same fact from the config fields: a
   * source with no tables has no dataset to name, but "declares no dataset
   * field" is a proxy that is true today and need not stay true.
   */
  shape?: string;
  config_fields: ConfigField[];
  auth_methods?: AuthMethod[];
  models?: ModelInfo[];
}

export interface ModelInfo {
  id: string;
  display_name: string;
  wire: string; // "anthropic" | "openai-compat" | "google-native" | "" (unknown)
  max_input_tokens?: number;
  max_output_tokens?: number;
  input_price_per_million?: number;
  output_price_per_million?: number;
  // Lifecycle from the upstream list endpoint when available —
  // e.g. "ACTIVE" / "LEGACY" on Bedrock. Empty when the upstream
  // does not expose it or the row came from our shipped catalog.
  lifecycle?: string;
}

// LiveModel extends ModelInfo with two derived fields:
//   source       — where the row came from: "catalog" (only in our
//                  shipped catalog), "live" (only in the upstream),
//                  "both" (matched).
//   dispatchable — true iff DecisionBox has a wire implementation
//                  for this model. Live rows whose family we don't
//                  implement (Nova, Titan, Cohere, …) come back with
//                  dispatchable=false so the UI can grey them out.
export interface LiveModel extends ModelInfo {
  source: 'catalog' | 'live' | 'both';
  dispatchable: boolean;
  // Limits the upstream live endpoint actually reported (never a catalog
  // estimate). Present on any row — including "both" — whose values came from
  // live detection; absent when only the catalog knew them. The dashboard
  // prefills the operator override fields only from these, so a catalog value
  // is never pinned as a manual override.
  live_max_input_tokens?: number;
  live_max_output_tokens?: number;
}

// LLMProviderEntry is one named provider entry on a project. Config holds
// CONNECTION fields (region, base_url, auth_method, …); model-scoped settings
// live on the LayerModel.
export interface LLMProviderEntry {
  // The reserved id "default" is the entry every layer inherits, and the only
  // one an older agent image can read credentials for. "blurb" is the
  // table-description entry's reserved id.
  id: string;
  label?: string;
  provider: string;
  config?: Record<string, string>;
}

// LayerModel is one layer's (provider entry, model) choice. Config holds
// model-scoped settings merged OVER the entry's config: max_input_tokens,
// max_output_tokens, wire_override, endpoint_id, reasoning_enabled,
// prompt_cache.
export interface LayerModel {
  provider_id?: string;
  model?: string;
  config?: Record<string, string>;
}

// LLMLayerDescriptor is one layer's metadata, served by GET /api/v1/llm/layers
// so the dashboard holds no copy of the layer list and a layer added
// server-side appears here without a front-end release.
export interface LLMLayerDescriptor {
  key: string;
  label: string;
  description: string;
  // "main" — the layers whose model choice changes what users see.
  // "small" — the cheap, high-volume or mechanical ones.
  group: 'main' | 'small';
  // This layer refuses reasoning-class models (table descriptions do: a
  // thinking model returns an empty description inside the small budget).
  // Surfaced so the picker can warn before a save the API would reject.
  refuses_reasoning_models: boolean;
}

// llmProviderSecretKey derives the secret-store key holding one provider
// entry's credential.
//
// It mirrors llmlayer.CredentialsKey in libs/go-common — the reserved ids map
// to the legacy keys so an existing project's secrets stay where they are, and
// any other id is hex-encoded because the cloud secret backends restrict the
// provider-side secret name's charset (GCP allows [A-Za-z0-9_-], Azure Key
// Vault only [A-Za-z0-9-]).
//
// Duplicated here rather than fetched because the dashboard writes the secret
// directly through PUT /projects/{id}/secrets/{key}. A drift would show up as
// a credential the agent cannot find, so llmProviderSecretKey has its own
// test pinning the same values the Go side pins.
export function llmProviderSecretKey(entryId: string): string {
  const id = entryId || 'default';
  if (id === 'default') return 'llm-credentials';
  if (id === 'blurb') return 'blurb-llm-credentials';
  // An entry id is validated to [A-Za-z0-9_-] on both sides, so every
  // character is one ASCII byte and charCodeAt gives the same bytes Go's
  // hex.EncodeToString does. isValidLLMProviderId is what keeps that true.
  let hex = '';
  for (let i = 0; i < id.length; i += 1) {
    hex += id.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return `llm-credentials-${hex}`;
}

// The reserved provider-entry ids. "default" is the entry every layer
// inherits and the only one an older agent image can read credentials for, so
// it is a slot that gets rewritten rather than a pointer that gets re-aimed.
export const DEFAULT_LLM_PROVIDER_ID = 'default';
export const BLURB_LLM_PROVIDER_ID = 'blurb';

// Azure Key Vault validates the COMPOSED secret name at 127 characters, and
// the key hex-encodes the id at two characters each — so the id is capped.
export const MAX_LLM_PROVIDER_ID_LEN = 32;

// isValidLLMProviderId mirrors llmlayer.ValidateProviderID: the charset the
// secret backends can store, and the length cap the composed Azure name
// imposes. Checked in the form so the user is told at the input rather than
// by a 400 on save.
export function isValidLLMProviderId(id: string): boolean {
  return id.length > 0 && id.length <= MAX_LLM_PROVIDER_ID_LEN && /^[A-Za-z0-9_-]+$/.test(id);
}

/**
 * Derives a provider entry's id from the name the user typed.
 *
 * The id is machine identity, not a label: it keys the entry's credential in
 * the secret backend (llmProviderSecretKey) and it is what each layer row
 * points at. That is why it is frozen once saved — renaming would orphan a
 * stored secret the backends have no DELETE for. None of which is a reason
 * to make someone type it, so it is derived from the name and never shown.
 *
 * `taken` keeps two entries whose names slugify alike from colliding, and
 * covers the reserved ids: an entry a user happens to call "Default" must
 * not land on the reserved slot an older agent image reads.
 */
export function llmProviderIdFromName(name: string, taken: Iterable<string>): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_LLM_PROVIDER_ID_LEN)
    .replace(/-+$/g, '');
  if (!base) return '';
  const used = new Set([...taken, DEFAULT_LLM_PROVIDER_ID, BLURB_LLM_PROVIDER_ID]);
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `-${n}`;
    const candidate = base.slice(0, MAX_LLM_PROVIDER_ID_LEN - suffix.length).replace(/-+$/g, '') + suffix;
    if (!used.has(candidate)) return candidate;
  }
  return '';
}

/**
 * What to call a provider entry on screen.
 *
 * The NAME the user gave it, else something human derived from what they
 * actually chose — the provider's registry display name, and for the two
 * reserved slots the job that slot does. Never the id: that is the secret
 * key and the layer rows' reference, and a user who was never asked to
 * type it should not have to read it. The fallback used to be
 * `${id} — ${provider}`, which showed "default — bedrock" for a connection
 * whose owner had typed neither word.
 */
export function llmEntryDisplayName(
  entry: { id: string; label?: string; provider?: string },
  providers: { id: string; name: string }[],
): string {
  const named = (entry.label || '').trim();
  if (named) return named;
  const provider = providers.find((p) => p.id === entry.provider)?.name
    || entry.provider
    || '';
  if (entry.id === DEFAULT_LLM_PROVIDER_ID) {
    return provider ? `Default · ${provider}` : 'Default';
  }
  if (entry.id === BLURB_LLM_PROVIDER_ID) {
    return provider ? `Table descriptions · ${provider}` : 'Table descriptions';
  }
  return provider || entry.id;
}

export interface LLMLayersResponse {
  version: number;
  layers: LLMLayerDescriptor[];
  // The reserved layer_models key holding the pair every layer without its
  // own row inherits.
  default_layer_key: string;
}

// ProjectLLMConfigResponse is the settings page's view of a project's
// per-layer configuration. For a project that has never been configured the
// values are SEEDED from its legacy fields and `seeded` is true — which is
// what makes the forced trip through settings a review rather than a
// seventeen-row data-entry exercise.
export interface ProjectLLMConfigResponse {
  configured: boolean;
  version: number;
  required_version: number;
  /**
   * The configuration revision, sent back as `if_llm_config_revision` so a
   * save made against a configuration that has since moved is refused
   * rather than applied over it.
   */
  revision?: number;
  providers: LLMProviderEntry[];
  layer_models: Record<string, LayerModel>;
  /** True while EITHER half below is derived from the legacy fields. */
  seeded: boolean;
  /**
   * The halves separately. They are stored independently, so a project can
   * have stored connections and a derived default model, or the reverse —
   * and an override must only ever be written against a pair someone has
   * actually saved.
   */
  seeded_providers?: boolean;
  seeded_layer_models?: boolean;
}

export interface LiveModelsResponse {
  models: LiveModel[];
  live_error?: string;
}

export interface AuthMethod {
  id: string;
  name: string;
  description: string;
  fields: ConfigField[];
  /**
   * How the credential is obtained. Absent means the fields above are a form
   * and what the operator types into it is the credential — the only shape
   * that existed before this field, and still the default.
   *
   * "authorization_code" is three-legged OAuth: there is no form, because the
   * credential is the durable grant a consent screen produces. A form
   * rendered from `fields` would show nothing and offer no way to connect, so
   * a caller must branch on this rather than on `fields` being empty.
   */
  flow?: string;
  /** Consent and token endpoints, present when flow is "authorization_code". */
  authorization?: AuthorizationCode;
}

export interface AuthorizationCode {
  /**
   * Whose OAuth app registration this method authenticates with — "google",
   * say. Declared rather than derived from the provider slug because one
   * registration serves several consumers: a customer who has registered a
   * Google client for one feature is not asked to register another.
   */
  provider: string;
  auth_url: string;
  token_url: string;
  /** Where a grant is ended (RFC 7009). Absent when the provider publishes none. */
  revoke_url?: string;
  /** Scopes the consent must grant; a partial grant is refused at exchange. */
  scopes: string[];
  /**
   * Scopes asked for so the connection can be labelled with the account behind
   * it. Requested alongside `scopes` but never required: withholding one costs
   * a display name, not a capability.
   */
  identity_scopes?: string[];
}

/**
 * credentialFieldFor returns the ONE credential input an auth method asks
 * for, or undefined where it asks for none (IAM role, workload identity,
 * ambient cloud credentials).
 *
 * The same question decides three things that must not disagree: whether the
 * form shows a credential input, whether a save has a credential to write,
 * and whether an entry can be left waiting for one. Asking it in three
 * places let a Bedrock entry whose failed access-key write was replaced by
 * IAM Role stay pending for a credential the form no longer accepts — and a
 * pending entry blocks the per-layer save, so there was no way out of it.
 *
 * Each auth method declares at most one credential field today: api_key for
 * direct providers, credentials_json for cloud blobs.
 */
export function credentialFieldFor(
  provider: ProviderMeta | undefined,
  authMethod: string,
): ConfigField | undefined {
  const method = (provider?.auth_methods ?? []).find((m) => m.id === authMethod);
  return (method?.fields ?? []).find((f) => f.type === 'credential');
}

export interface ConfigField {
  key: string;
  label: string;
  description: string;
  required: boolean;
  type: string;
  default: string;
  placeholder: string;
  options?: ConfigOption[];
  free_text?: boolean;
}

export interface ConfigOption {
  value: string;
  label: string;
}

export interface DiscoveryRunStatus {
  id: string;
  project_id: string;
  status: string; // pending, running, paused, completed, failed, cancelled
  // Set once the run has saved a result. Present on a COMPLETED run, and
  // also on a failed one that saved a partial discovery before dying — which
  // is why "can this be discarded" cannot be answered from status alone.
  // Omitted by the API (omitempty) until there is a result.
  discovery_id?: string;
  // Set once an operator has discarded the run. The status stays `failed` or
  // `cancelled`, so this is the only way to tell an archived run apart — and
  // a getRun refresh can still return one, which is how a tab came to keep
  // offering Discard on a run another tab had already discarded.
  discarded_at?: string;
  phase: string;
  phase_detail: string;
  progress: number; // 0-100
  started_at: string;
  updated_at: string;
  completed_at: string | null;
  error: string;
  // Per-step rows live in the discovery_run_steps collection now and are
  // streamed via api.listRunSteps(runId, sinceID). The legacy embedded
  // `steps` array is gone — see PR splitting them out for the 16MB
  // BSON limit.
  total_queries: number;
  successful_queries: number;
  failed_queries: number;
  insights_found: number;
  schema_tokens?: number;
  schema_table_count?: number;
  schema_lookup_calls?: number;
  schema_search_calls?: number;
  correlation_lookup_calls?: number;
  analysis_step_index_upserts?: number;
  analysis_step_index_search_calls?: number;
  analysis_steps_dropped?: number;

  // Resume (issue #438). All optional: a run that predates checkpointing
  // reads back without them, which is correct — it has nothing to resume.
  //
  // attempt counts how many times the run has been started.
  // last_checkpoint_step is the highest exploration step with a checkpoint,
  // and is what makes Resume offerable on a failed run (zeroed on success).
  // active_ms is cumulative ACTIVE compute across attempts, so elapsed time
  // does not include the hours a failed run sat waiting to be noticed.
  attempt?: number;
  last_checkpoint_step?: number;
  active_ms?: number;
  // last_resumed_at is when the latest attempt was requested. The elapsed
  // label needs it: active_ms excludes the attempt currently running (each
  // attempt books its time at its terminal write), so a live resumed run's
  // elapsed is active_ms plus the time since this attempt began.
  last_resumed_at?: string;

  // Operator pause (issue #508). `status` gains "paused": not running, not
  // terminal, and resumable.
  //
  // pause_requested_at is set while a run is DRAINING — the operator has
  // asked, and the agent stops at its next checkpointed seam. The status
  // stays "running" through that window, because an agent is alive and
  // querying the warehouse, so this field is the only way to render
  // "Pausing…". Read it together with the status: a request can still be on
  // a run that finished or was cancelled before the agent reached a seam.
  //
  // pause_deadline_at is when an unhonoured request LAPSES. Past it the
  // agent ignores the request, so the UI must stop claiming the run is
  // pausing. Absent when the deployment disabled the deadline, in which case
  // the request stands until something acts on it.
  //
  // last_paused_at is when the run actually entered "paused". Kept across a
  // later resume, so it explains a gap in the middle of a run's history.
  pause_requested_at?: string;
  pause_deadline_at?: string;
  last_paused_at?: string;
}

// RunStep is one row in the live run-step stream. `id` is the opaque
// cursor — the dashboard echoes the last row's `id` back as `since`
// on the next poll. The other fields are the per-step semantic data.
export interface RunStep {
  id: string;
  phase: string;
  step_num: number;
  timestamp: string;
  type: string; // phase_start, query, analysis, insight, error, info
  message: string;
  llm_thinking: string;
  query: string;
  query_result: string;
  row_count: number;
  query_time_ms: number;
  query_fixed: boolean;
  // warehouse_id is the datasource this step's query ran against
  // (multi-warehouse); empty on non-query steps + single-warehouse runs.
  warehouse_id?: string;
  insight_name: string;
  insight_severity: string;
  error: string;
  input_tokens?: number;
  output_tokens?: number;
}

// DebugLogEntry mirrors services/api/models/DebugLogEntry — the lean,
// public-safe projection of an agent debug log event. The server
// withholds raw LLM system prompts and raw query result rows (those stay
// in Mongo); LLM responses are included but truncated to ~4KB (UTF-8-safe).
// Safe to render directly in the UI.
export interface DebugLogEntry {
  id: string;
  discovery_run_id: string;
  created_at: string;
  log_type: string;
  component: string;
  operation: string;
  phase?: string;
  step?: number;
  duration_ms?: number;
  success: boolean;
  // SQL fields (present for execute_query). `sql_query_fixed` is set when
  // the SQL fixer rewrote the query on retry — the executed query is
  // `sql_query_fixed` if non-empty, otherwise `sql_query`.
  sql_query?: string;
  sql_query_fixed?: string;
  query_purpose?: string;
  row_count?: number;
  fix_attempts?: number;
  query_error?: string;
  // LLM fields (present for create_message) — response is capped
  // server-side to keep polls cheap; look at the ...[truncated] suffix.
  llm_model?: string;
  llm_response?: string;
  llm_input_tokens?: number;
  llm_output_tokens?: number;
  error_message?: string;
}

export type FeedbackTargetType = 'insight' | 'recommendation' | 'exploration_step';

/**
 * Mirrors the server's bound on a feedback comment
 * (`models.MaxFeedbackCommentLen`). The editor caps input at it so a reader
 * cannot write a comment the API will refuse: the refusal would lose the
 * rating too, and `FeedbackButtons` has nowhere to show it.
 *
 * Counted in CODE POINTS, as the server counts runes — see `clampToCodePoints`.
 */
export const MAX_FEEDBACK_COMMENT_LEN = 2000;

/**
 * Truncates to a number of Unicode code points.
 *
 * `String.length`, `slice` and an input's `maxLength` all count UTF-16 code
 * units, so an emoji counts twice where the server counts it once: a comment
 * of 1500 emoji is within the server's bound and would be cut to 1000 by a
 * unit-based limit, and slicing at a unit boundary can split a surrogate pair
 * and leave half a character behind. Spreading the string iterates code
 * points, which is the unit both ends then agree on.
 */
export function clampToCodePoints(value: string, max: number): string {
  const points = [...value];
  return points.length <= max ? value : points.slice(0, max).join('');
}

/** One reader's rating of one finding. A rating belongs to its author. */
export interface Feedback {
  id: string;
  project_id: string;
  discovery_id: string;
  user_id: string;
  target_type: FeedbackTargetType;
  target_id: string;
  rating: 'like' | 'dislike';
  comment?: string;
  created_at: string;
}

/**
 * What the API reports for one rated finding: the caller's own rating, and the
 * totals across every reader.
 *
 * `mine` is `null` — not absent — when the caller has not rated the finding.
 * That difference is what decides whether a thumb renders filled: a finding
 * eight colleagues liked is not one *you* liked.
 */
export interface TargetFeedback {
  discovery_id: string;
  target_type: FeedbackTargetType;
  target_id: string;
  mine: Feedback | null;
  likes: number;
  dislikes: number;
}

// Discovery clarifying questions — the agent's post-run questions to the analyst.
export type QuestionAnswerType = 'boolean' | 'single_choice' | 'multi_choice' | 'free_text';
export type QuestionTargetType = 'insight' | 'recommendation' | 'table' | 'area';

export interface QuestionOption {
  id: string;
  label: string;
}

// --- Compounding discovery: Discovery Ledger + evolution (enterprise-backed) ---

export type EvolutionMode = 'off' | 'suggest_only' | 'admin_approval' | 'auto';
export type FrontierPolicy = 'breadth_first' | 'depth_first' | 'balanced';

export interface EvolutionSettings {
  project_id: string;
  evolution_mode: EvolutionMode;
  frontier_policy: FrontierPolicy;
  max_findings?: number;
}

export interface LedgerFinding {
  id: string;
  area: string;
  name: string;
  description?: string;
  key_metric?: string;
  evidence?: string;
  severity: string;
  status: string; // confirmed | monitoring | changed | resolved | refuted
  affected_count?: number;
  seen_count: number;
  liked?: boolean;
  first_seen: string;
  last_seen: string;
  // Archived by the retention cap. The investigation view never returns these;
  // the investigation graph does, so a long history can still be retraced.
  archived?: boolean;
}

export interface LedgerTask {
  id: string;
  title?: string; // short, plain-language label (older tasks fall back to text)
  text: string;
  kind: string; // next_task | hypothesis
  status: string;
  supersedes?: string; // id of the task this one continued (a resolved thread)
}

export interface LedgerCoverage {
  explored_tables: string[];
  area_depth?: Record<string, number>;
  total_tables: number;
  // Cube-shaped datasources have no tables, so they contribute nothing to the
  // counts above. Their coverage is a record of which metrics and dimensions
  // have been queried — deliberately not a fraction, since a cube's slices are
  // combinatorial and never "done".
  explored_catalog_items?: string[];
  total_catalog_items?: number;
  summary: string;
}

export interface ConvergencePoint {
  run_id: string;
  new_findings: number;
  /** The size of the ACTIVE LEDGER after the run, not what the run produced. */
  total_findings: number;
  /** new_findings / total_findings: how fast the ledger is still GROWING. Not
   *  the share of this run's own output that was new — a run adding ten new
   *  findings to a hundred-finding ledger scores 0.09 having repeated nothing. */
  marginal_ratio: number;
  /** How many distinct findings the run itself surfaced: created plus carried
   *  ones seen again. With new_findings this gives the run's own novelty, which
   *  is the repetition rate. Absent on runs recorded before it was measured —
   *  so zero means "not measured", never "this run found nothing". */
  run_findings?: number;
  date: string;
}

export interface LedgerView {
  coverage: LedgerCoverage;
  convergence: ConvergencePoint[];
  findings: LedgerFinding[];
  tasks: LedgerTask[];
  // Closed tasks referenced via a `supersedes` link from an open task, so a
  // follow-up's parent chain can be shown inline. Only the referenced ones.
  ancestors?: LedgerTask[];
  // Set while a finished run is still being folded into the ledger. A run is
  // marked completed before that happens, so until this clears, everything
  // else in the view is the state from BEFORE the newest run. Absent on an API
  // that predates it, which reads the same as "not updating".
  updating?: LedgerUpdating | null;
}

export interface LedgerUpdating {
  run_id: string;
  since: string;
}

// --- Investigation graph (enterprise-backed, additive to the view above) ---
//
// A flat node + edge list rather than a nested tree: `supersedes` chains can
// cycle, and the client lays the tree out itself. Every node carries a
// `node_id` and every edge references one, because a run is identified by two
// different ids (its run id and the discovery it produced) and a bare id could
// not say which an edge means.

/** Node kinds, as they appear in a `node_id` prefix and in `GraphEdge`. */
export type GraphNodeKind =
  | 'run' | 'disc' | 'finding' | 'task' | 'insight' | 'rec' | 'learning' | 'proposal';

/** Edge kinds. A closed set, each in one canonical direction. */
export type GraphEdgeKind =
  | 'found' | 'seen_in' | 'evidenced_by' | 'in_run' | 'recommends_on'
  | 'grew_from' | 'answered_by' | 'supersedes'
  | 'opened' | 'closed' | 'pursued' | 'learned' | 'proposed';

export interface GraphEdge {
  from: string;
  to: string;
  kind: GraphEdgeKind;
}

export interface FindingSighting {
  run_id: string;
  discovery_id: string;
  date: string;
  key_metric?: string;
  affected_count?: number;
  severity?: string;
  insight_id?: string;
}

export interface FindingStatusChange {
  status: string;
  reason?: string;
  run_id?: string;
  discovery_id?: string;
  at: string;
  source?: string; // reflection | trend | backfill
}

export interface GraphRun {
  node_id: string;
  run_id?: string;
  discovery_id?: string;
  date?: string;
  run_type?: string;
  areas?: string[];
  warehouse_id?: string;
  new_findings: number;
  /** The size of the active ledger after the run, not what the run produced. */
  total_findings: number;
  /** A ledger GROWTH rate (new_findings / total_findings), not a repetition
   *  rate. See run_findings for the latter. */
  marginal_ratio: number;
  /** How many distinct findings the run itself surfaced. Absent on older runs,
   *  where zero means "not measured". */
  run_findings?: number;
  /** How many of this run's findings never reached the ledger. Zero on every
   *  healthy run; non-zero means the counts above understate it. */
  unrecorded_findings?: number;
  /** Which run of the investigation this is, oldest = 1, counted over the
   *  whole history rather than over this response — which carries a window.
   *  Absent when the run cannot be dated, and from an API that predates it. */
  ordinal?: number;
  /** The run this edge points at could not be found (a deleted discovery). */
  missing?: boolean;
}

export interface GraphFinding {
  node_id: string;
  id: string;
  name?: string;
  area?: string;
  severity?: string;
  status?: string;
  seen_count: number;
  first_seen?: string;
  last_seen?: string;
  archived?: boolean;
  source_insight_ids?: string[];
  answered_task_ids?: string[];
  sightings?: FindingSighting[];
  status_history?: FindingStatusChange[];
  missing?: boolean;
}

export interface GraphTask {
  node_id: string;
  id: string;
  title?: string;
  text?: string;
  kind?: string;
  status?: string;
  supersedes?: string;
  origin_finding_ids?: string[];
  resolved_by_finding_ids?: string[];
  pursued_in_run_ids?: string[];
  created_run_id?: string;
  created_discovery_id?: string;
  closed_run_id?: string;
  closed_discovery_id?: string;
  closed_at?: string;
  close_reason?: string;
  missing?: boolean;
}

export interface GraphInsight {
  node_id: string;
  id: string;
  discovery_id?: string;
  name?: string;
  area?: string;
  severity?: string;
  validation_verdict?: string;
  missing?: boolean;
}

export interface GraphRecommendation {
  node_id: string;
  id: string;
  discovery_id?: string;
  title?: string;
  priority?: number;
  related_insight_ids?: string[];
  validation_verdict?: string;
}

export interface GraphLearning {
  node_id: string;
  id: string;
  category?: string;
  note?: string;
  relevance?: number;
  run_id?: string;
  discovery_id?: string;
}

export interface GraphProposal {
  node_id: string;
  id: string;
  action?: string;
  area_id?: string;
  area_name?: string;
  rationale?: string;
  status?: string;
  created_run_id?: string;
  source_discovery_id?: string;
}

/** Which lists were cut to keep the response bounded. */
export interface GraphTruncation {
  runs: boolean;
  learnings: boolean;
  recommendations: boolean;
  finding_trails: boolean;
  /** A long-lived thread's pursuit history was clipped to the run window. */
  task_pursuits: boolean;
}

export interface LedgerGraph {
  runs: GraphRun[];
  findings: GraphFinding[];
  tasks: GraphTask[];
  insights: GraphInsight[];
  recommendations: GraphRecommendation[];
  learnings: GraphLearning[];
  proposals: GraphProposal[];
  edges: GraphEdge[];
  truncated: GraphTruncation;
}

export interface PackProposal {
  id: string;
  project_id: string;
  action: string; // add_area | edit_area | disable_area | enable_area
  area_id: string;
  area_name?: string;
  prompt?: string;
  keywords?: string[];
  rationale: string;
  status: string; // proposed | approved | rejected | applied | reverted
  decided_by?: string;
  decided_at?: string;
  applied_at?: string;
  created_at: string;
}

export interface DiscoveryQuestion {
  id: string;
  project_id: string;
  run_id: string;
  discovery_id: string;
  question: string;
  rationale: string;
  linked_target: { type: QuestionTargetType; id: string };
  answer_type: QuestionAnswerType;
  options?: QuestionOption[];
  status: 'pending' | 'answered' | 'dismissed';
  answer?: string;
  answer_option_ids?: string[];
  answer_note?: string;
  // Populated once the question is resolved. answer_source_id links the answer
  // to the knowledge-base note it created, so the review surfaces can point the
  // analyst at the note they can edit.
  answered_by?: string;
  answered_at?: string;
  answer_source_id?: string;
  created_at: string;
  updated_at?: string;
}

// Payload for answering: send only the fields the answer_type needs; the server
// derives the canonical answer text and materializes the KB note.
export interface QuestionAnswerPayload {
  answer_bool?: boolean;
  answer_option_ids?: string[];
  answer?: string;
  answer_note?: string;
}

export interface Pricing {
  id?: string;
  llm: Record<string, Record<string, { input_per_million: number; output_per_million: number }>>;
  warehouse: Record<string, { cost_model: string; cost_per_tb_scanned_usd: number }>;
}

export interface SecretEntryResponse {
  key: string;
  masked: string;
  updated_at: string;
  warning?: string;
}

/** A warehouse connection as typed, tested before it is saved. */
export interface WarehouseCandidate {
  warehouse: {
    provider: string;
    project_id?: string;
    datasets: string[];
    location?: string;
    config: Record<string, string>;
  };
  credential?: string;
}

export interface WarehouseSchemasResult {
  success: boolean;
  supported?: boolean;
  schemas?: string[];
  error?: string;
}

export interface TestConnectionResult {
  success: boolean;
  error?: string;
  provider?: string;
  model?: string;
  datasets?: string[];
  /**
   * A warehouse test only: whether the account could change data, read from
   * its own grants ("none", "write", or "unknown" where the source cannot
   * tell). Absent from an older agent.
   */
  write_access?: { access: 'none' | 'write' | 'unknown'; found?: string[] };
}

// --- Vector Search Types ---

export interface EmbeddingProviderMeta {
  id: string;
  name: string;
  description: string;
  config_fields: ConfigField[];
  auth_methods?: AuthMethod[];
  models: EmbeddingModelMeta[];
}

export interface EmbeddingModelMeta {
  id: string;
  name: string;
  dimensions: number;
}

export interface SearchRequest {
  query: string;
  types?: string[];
  limit?: number;
  min_score?: number;
  filters?: { severity?: string; analysis_area?: string };
}

export interface CrossProjectSearchRequest {
  query: string;
  embedding_model: string;
  types?: string[];
  limit?: number;
  min_score?: number;
}

export interface SearchResultItem {
  id: string;
  // 'source_chunk' is returned when an answer cites a knowledge-source
  // document (an upload, URL, or a file synced from external storage)
  // rather than a discovery finding. Such a citation has no
  // discovery_id, and links to the project's knowledge sources instead
  // of an insight or recommendation — callers switching on this field
  // must handle it rather than defaulting it to a recommendation.
  // 'web' is an outside page an answer rests on (enterprise web tools): it
  // carries url and fetched_at and links out, never into the project.
  type: 'insight' | 'recommendation' | 'source_chunk' | 'web';
  score: number;
  name: string;
  title?: string;
  description: string;
  severity?: string;
  analysis_area?: string;
  discovery_id: string;
  discovered_at: string;
  /** The page a 'web' citation rests on, and when it was read. */
  url?: string;
  fetched_at?: string;
  project_id?: string;
  project_name?: string;
  validation?: InsightValidation;
  // The duplicate check's marks, carried because search is a reading surface
  // like any other list: a restatement and the row it restates embed almost
  // identically, so one query returns BOTH, adjacent. Without these the
  // search results would show as two findings the pair every other list
  // folds into one. Absent on a canonical row and on a source_chunk.
  duplicate_of?: string;
  similarity_score?: number;
}

export interface SearchResponse {
  results: SearchResultItem[];
  embedding_model: string;
  projects_searched?: number;
  projects_excluded?: number;
}

// SeedContext anchors an Ask conversation to one insight / recommendation the
// user launched "Ask about this" from. The client passes {type,id} (+ a title
// for the chip); the server hydrates the authoritative grounding text by id —
// the client never supplies prompt text.
export interface SeedContext {
  type: 'insight' | 'recommendation';
  id: string;
  title: string;
}

export interface AskRequest {
  question: string;
  limit?: number;
  session_id?: string;
  // Sent on the first turn of a seeded conversation ({type,id} only — the server
  // hydrates the grounding text and persists it on the session).
  seed_context?: { type: string; id: string };
  // The conversation surface for a NEW session; omitted means `ask`, which is
  // what every session before the field existed is. On a follow-up turn the
  // server only checks it against the session's own surface.
  surface?: string;
  // Which data source the turn is about. Omitted lets the server choose.
  datasource_id?: string;
  // On a bot's conversation: the card this question replies to. The server
  // checks it is the asker's own, from this bot, and gives the bot its text.
  reply_to?: string;
}

export interface AskSuggestionsResponse {
  questions: string[];
}

export interface AskResponse {
  answer: string;
  sources: SearchResultItem[];
  model: string;
  session_id: string;
  input_tokens?: number;
  output_tokens?: number;
}

export interface AskSession {
  id: string;
  project_id: string;
  user_id: string;
  title: string;
  messages: AskSessionMessage[];
  message_count: number;
  created_at: string;
  updated_at: string;
  // Present when the conversation was launched from an insight / recommendation
  // ("Ask about this"). The list endpoint returns the ref (type/id/label) so the
  // drawer can show prior conversations for the entity on screen.
  seed_context?: { type: string; id: string; label?: string };
}

export interface AskSessionMessage {
  question: string;
  answer: string;
  sources: AskSessionSource[];
  model: string;
  input_tokens?: number;
  output_tokens?: number;
  created_at: string;
  /** Who started the exchange: absent when the person asked; 'bot_note'
   *  when a bot wrote first (the question is not shown); 'schedule' when it
   *  answered one of the person's scheduled questions; 'alert' when one of
   *  their alerts' conditions held. */
  origin?: 'bot_note' | 'schedule' | 'alert';
  /** The schedule that asked, when origin is 'schedule' or 'alert'. */
  schedule_id?: string;
  /** What the person was replying to with this question: one of a bot's
   *  cards, by id and title. */
  reply_to?: { id: string; title: string };
}

export interface AskSessionSource {
  id: string;
  type: string;
  name: string;
  score: number;
  severity?: string;
  analysis_area?: string;
  description?: string;
  discovery_id: string;
  /** Set on a 'web' source: the page, and when it was read. */
  url?: string;
  fetched_at?: string;
}

export interface StandaloneInsight {
  id: string;
  project_id: string;
  discovery_id: string;
  domain: string;
  category: string;
  analysis_area: string;
  name: string;
  description: string;
  severity: string;
  affected_count: number;
  risk_score: number;
  confidence: number;
  metrics: Record<string, unknown>;
  indicators: string[];
  target_segment: string;
  source_steps?: number[];
  /** Outside web pages among the cited steps, derived by the agent. */
  external_sources?: WebSource[];
  validation?: InsightValidation;
  evidence_scoring?: Scoring;
  embedding_text?: string;
  embedding_model?: string;
  duplicate_of?: string;
  similarity_score?: number;
  discovered_at: string;
  created_at: string;
}

export interface StandaloneRecommendation {
  id: string;
  project_id: string;
  discovery_id: string;
  domain: string;
  category: string;
  recommendation_category: string;
  title: string;
  description: string;
  priority: number;
  target_segment: string;
  segment_size: number;
  expected_impact: { metric: string; estimated_improvement: string; reasoning?: string };
  actions: string[];
  related_insight_ids?: string[];
  confidence: number;
  severity?: string;
  validation?: InsightValidation;
  evidence_scoring?: Scoring;
  embedding_text?: string;
  embedding_model?: string;
  duplicate_of?: string;
  similarity_score?: number;
  created_at: string;
}

export interface SearchHistoryEntry {
  id: string;
  user_id: string;
  project_id: string;
  query: string;
  type: 'search' | 'ask';
  results_count: number;
  top_result_ids?: string[];
  top_result_score?: number;
  answer_summary?: string;
  source_ids?: string[];
  llm_model?: string;
  input_tokens?: number;
  output_tokens?: number;
  created_at: string;
}

// --- Bookmark List / Bookmark / Read Mark types ---

export interface BookmarkList {
  id: string;
  project_id: string;
  user_id: string;
  name: string;
  description?: string;
  color?: string;
  created_at: string;
  updated_at: string;
  item_count: number;
}

export interface Bookmark {
  id: string;
  list_id: string;
  project_id: string;
  user_id: string;
  discovery_id: string;
  target_type: 'insight' | 'recommendation';
  target_id: string;
  note?: string;
  created_at: string;
}

// BookmarkItem is a bookmark joined with its resolved target. When the source
// insight or recommendation has been deleted, `deleted` is true and `target` is
// undefined — the UI should render a "[removed]" placeholder.
export interface BookmarkItem {
  bookmark: Bookmark;
  target?: StandaloneInsight | StandaloneRecommendation;
  deleted?: boolean;
}

export interface BookmarkListWithItems extends BookmarkList {
  items: BookmarkItem[];
}

// System inventory (GET /api/v1/system). `kind` is open-ended on purpose
// — the System page renders whatever the registry reports, so a build that
// registers a new kind still displays. Keep these fields in sync with
// libs/go-common/systeminfo.Descriptor.
export type SystemComponentKind = 'service' | 'worker' | (string & {});

export interface SystemComponent {
  name: string;
  kind: SystemComponentKind;
  version?: string;
  commit?: string;
  build_date?: string;
  // Parent service a worker runs inside (e.g. "API"); empty for services.
  runs_in?: string;
  // Clarification — e.g. that a worker shares its parent image's version.
  note?: string;
}

export interface SystemInfo {
  components: SystemComponent[];
}

// AppConfig carries deployment-level capability flags the dashboard reads
// once at load. ai_config_managed is true when this deployment routes all
// inference through a managed gateway (server-side AI_GATEWAY_URL set): the
// AI/Embedding + Blurb settings tabs and the AI/embedding/blurb new-project
// wizard steps are hidden because the config is preset and immutable
// server-side. The server, not the UI, is authoritative — this only drives
// what we bother rendering.
export interface AppConfig {
  ai_config_managed: boolean;
}

// --- API Functions ---

// Me is the authenticated principal returned by GET /api/v1/me. Permissions is
// the union resolved from the user's roles (advanced RBAC, #321); it is empty
// on community deployments (no resolver registered) and populated by the
// enterprise RBAC engine.
export interface Me {
  sub: string;
  email: string;
  org_id: string;
  // roles is the GENUINE role set (the project ACL keys on it). effective_roles
  // is the RESOLVED tier set (advanced RBAC #321): a custom role resolves to a
  // built-in-equivalent tier (member/admin) the genuine set doesn't carry, so
  // role-tier UI gates must read effective_roles. On community it equals roles.
  roles: string[];
  effective_roles?: string[];
  permissions?: string[];
  // permissions_enforced is true when the API gates on `permissions` (a
  // permission resolver is registered); false when the role tier decides.
  permissions_enforced?: boolean;
}

export const api = {
  // Providers (dynamic — registered in Go via init())
  listLLMProviders: () => request<ProviderMeta[]>('/api/v1/providers/llm'),
  listLiveLLMModels: (providerID: string, config: Record<string, string>) =>
    request<LiveModelsResponse>(`/api/v1/providers/llm/${encodeURIComponent(providerID)}/models/live`, {
      method: 'POST',
      body: JSON.stringify({ config }),
    }),
  // slot defaults to "llm" on the server. Pass "blurb_llm" to read the
  // project's blurb-LLM slot (project.blurb_llm + blurb-llm-credentials),
  // which falls back to the analysis-LLM slot when no blurb override is
  // configured (matching the agent's resolveBlurbLLM behaviour).
  listLiveLLMModelsForProject: (projectID: string, slot?: 'llm' | 'blurb_llm') =>
    request<LiveModelsResponse>(`/api/v1/projects/${encodeURIComponent(projectID)}/providers/llm/models/live`, {
      method: 'POST',
      body: JSON.stringify(slot ? { slot } : {}),
    }),
  // Models reachable on one NAMED provider entry, or on the entry a given
  // layer resolves to. The server reads that entry's own config and
  // credential chain, so a secondary entry with no secret of its own fails
  // here exactly as it would fail a run — rather than appearing to work
  // because the default entry's key was in the environment.
  listLiveLLMModelsForProvider: (
    projectID: string,
    body: { provider_id?: string; layer?: string },
  ) =>
    request<LiveModelsResponse>(`/api/v1/projects/${encodeURIComponent(projectID)}/providers/llm/models/live`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  // The layer vocabulary, as data.
  listLLMLayers: () => request<LLMLayersResponse>('/api/v1/llm/layers'),
  // A project's per-layer configuration for the settings page, seeded from
  // the legacy fields when it has never been configured.
  getProjectLLMConfig: (projectID: string) =>
    request<ProjectLLMConfigResponse>(`/api/v1/projects/${encodeURIComponent(projectID)}/llm/config`),
  listWarehouseProviders: () => request<ProviderMeta[]>('/api/v1/providers/warehouse'),

  // System inventory — component + worker versions (System page)
  getSystemInfo: () => request<SystemInfo>('/api/v1/system'),

  // Deployment capability flags (drives which config surfaces the UI renders)
  getAppConfig: () => request<AppConfig>('/api/v1/config'),

  // The confidence engine's calibration, per version. Fetched rather than
  // duplicated here, so a document scored by an earlier engine version is
  // explained with the cutoffs that actually scored it.
  getScoringEngines: () => request<ScoringEngines>('/api/v1/scoring/engines'),

  // Authenticated principal — roles + resolved permissions (advanced RBAC).
  getMe: () => request<Me>('/api/v1/me'),

  // Domain Packs (CRUD)
  listDomainPacks: () => request<DomainPack[]>('/api/v1/domain-packs'),
  getDomainPack: (slug: string) => request<DomainPack>(`/api/v1/domain-packs/${slug}`),
  createDomainPack: (pack: Partial<DomainPack>) =>
    request<DomainPack>('/api/v1/domain-packs', { method: 'POST', body: JSON.stringify(pack) }),
  updateDomainPack: (slug: string, pack: Partial<DomainPack>) =>
    request<DomainPack>(`/api/v1/domain-packs/${slug}`, { method: 'PUT', body: JSON.stringify(pack) }),
  deleteDomainPack: (slug: string) =>
    request<{ deleted: string }>(`/api/v1/domain-packs/${slug}`, { method: 'DELETE' }),
  importDomainPack: (data: PortableDomainPack) =>
    request<DomainPack>('/api/v1/domain-packs/import', { method: 'POST', body: JSON.stringify(data) }),
  exportDomainPack: (slug: string) =>
    request<PortableDomainPack>(`/api/v1/domain-packs/${slug}/export`),

  // Domains
  listDomains: () => request<Domain[]>('/api/v1/domains'),
  listCategories: (domain: string) => request<Category[]>(`/api/v1/domains/${domain}/categories`),
  getProfileSchema: (domain: string, category: string) =>
    request<Record<string, unknown>>(`/api/v1/domains/${domain}/categories/${category}/schema`),
  getAnalysisAreas: (domain: string, category: string) =>
    request<AnalysisArea[]>(`/api/v1/domains/${domain}/categories/${category}/areas`),

  // Projects
  createProject: (data: Partial<Project>) =>
    request<Project>('/api/v1/projects', { method: 'POST', body: JSON.stringify(data) }),
  listProjects: () => request<Project[]>('/api/v1/projects'),
  getProject: (id: string) => request<Project>(`/api/v1/projects/${id}`),
  updateProject: (id: string, data: Partial<Project>) =>
    request<Project>(`/api/v1/projects/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  // deleteProject performs a full cascade delete (Mongo, Qdrant, and
  // mongo-backed secrets). `secrets_skipped: true` means an external
  // secret manager (GCP/AWS/Azure) is configured and the user must
  // clean up warehouse credentials via the cloud console themselves.
  // 409 from the server when a schema-indexing run is in flight —
  // user must cancel that first via POST .../schema-index/cancel.
  deleteProject: (id: string) =>
    request<{ deleted: string; secrets_skipped: boolean }>(
      `/api/v1/projects/${id}`,
      { method: 'DELETE' }
    ),

  // Prompts
  getPrompts: (projectId: string) =>
    request<ProjectPrompts>(`/api/v1/projects/${projectId}/prompts`),
  updatePrompts: (projectId: string, prompts: ProjectPrompts) =>
    request<ProjectPrompts>(`/api/v1/projects/${projectId}/prompts`, { method: 'PUT', body: JSON.stringify(prompts) }),

  // Schema indexing lifecycle
  //
  // Status / retry / reindex surface the background worker loop that
  // builds per-project schema vectors in Qdrant. Dashboard polls status
  // every 2s while the project-detail page is live; POST retry is only
  // valid from `failed`; POST reindex forces a full rebuild from any
  // state (drops the collection + flips to pending_indexing).
  getSchemaIndexStatus: (projectId: string) =>
    request<SchemaIndexStatus>(`/api/v1/projects/${projectId}/schema-index/status`),
  // listSchemaIndexRuns returns the durable per-datasource index-run history,
  // newest first. Unlike status (live, project-level, reset each run) these
  // records survive the next run — they back the Data Warehouse panel's history
  // table and the project-page per-datasource roll-up. `datasourceId` filters to
  // one data source; omit it to list every data source's runs. `latest` returns
  // just the most recent run per datasource (the roll-up's source — one line per
  // datasource with no paging-induced omissions); it ignores datasourceId/limit.
  listSchemaIndexRuns: (projectId: string, datasourceId?: string, limit?: number, latest?: boolean) => {
    const params = new URLSearchParams();
    if (datasourceId) params.set('datasource_id', datasourceId);
    if (limit) params.set('limit', String(limit));
    if (latest) params.set('latest', '1');
    const qs = params.toString();
    return request<{ runs: SchemaIndexRun[] }>(
      `/api/v1/projects/${projectId}/schema-index/runs${qs ? '?' + qs : ''}`
    );
  },
  retrySchemaIndex: (projectId: string) =>
    request<{ status: string }>(`/api/v1/projects/${projectId}/schema-index/retry`, { method: 'POST' }),
  // cancelSchemaIndex signals the in-flight indexing run to stop. The
  // status transition (→ "cancelled") happens asynchronously once the
  // worker sees the cancel via context — the dashboard's 2s status
  // poll picks it up.
  cancelSchemaIndex: (projectId: string) =>
    request<{ status: string }>(`/api/v1/projects/${projectId}/schema-index/cancel`, { method: 'POST' }),
  reindexSchema: (projectId: string) =>
    request<{ status: string }>(`/api/v1/projects/${projectId}/reindex`, { method: 'POST' }),
  // invalidateSchemaCache drops the project_schema_cache rows so the next
  // indexing run skips the cache and rediscovers from the warehouse.
  // Used by Settings → Advanced "Clear schema cache". 409 when an
  // indexing run is in flight; 503 when the API instance has no cache
  // wired (Qdrant-less builds).
  invalidateSchemaCache: (projectId: string) =>
    request<{ status: string }>(
      `/api/v1/projects/${projectId}/schema-index/invalidate-cache`,
      { method: 'POST' }
    ),
  // getSchemaCacheInfo returns metadata about the project's schema
  // cache (last_cached_at, cached). Used by Settings → Advanced to
  // render "Last cached: …" next to the Clear button.
  getSchemaCacheInfo: (projectId: string) =>
    request<SchemaCacheInfo>(
      `/api/v1/projects/${projectId}/schema-index/cache-info`
    ),
  // listSchemaIndexLogs returns agent stderr lines captured during
  // indexing runs. `since` (ISO 8601) cursor keeps the tail poll cheap —
  // only lines newer than the timestamp come back.
  listSchemaIndexLogs: (projectId: string, since?: string, limit?: number) => {
    const params = new URLSearchParams();
    if (since) params.set('since', since);
    if (limit) params.set('limit', String(limit));
    const qs = params.toString();
    return request<SchemaIndexLogLine[]>(
      `/api/v1/projects/${projectId}/schema-index/logs${qs ? '?' + qs : ''}`
    );
  },

  // Schema editor (Data Warehouse → Advanced). Browse a datasource's indexed
  // tables, rewrite blurbs / remove columns / delete tables (member+), and read
  // the manual-edit audit trail. Edits are ephemeral (wiped by the next
  // re-index) but recorded — listSchemaEdits.since_last_index powers the
  // "N manual edits will be lost" warning before a re-index / cache clear.
  listSchemaEditorTables: (projectId: string, datasourceId?: string, search?: string, limit?: number) => {
    const params = new URLSearchParams();
    if (datasourceId) params.set('datasource_id', datasourceId);
    if (search) params.set('search', search);
    if (limit) params.set('limit', String(limit));
    const qs = params.toString();
    return request<SchemaEditorTablesResponse>(
      `/api/v1/projects/${projectId}/schema-editor/tables${qs ? '?' + qs : ''}`
    );
  },
  updateSchemaEditorTable: (projectId: string, table: string, input: UpdateSchemaTableInput, datasourceId?: string) => {
    const params = new URLSearchParams();
    if (datasourceId) params.set('datasource_id', datasourceId);
    params.set('table', table);
    return request<SchemaEditorTable>(
      `/api/v1/projects/${projectId}/schema-editor/tables?${params.toString()}`,
      { method: 'PUT', body: JSON.stringify(input) }
    );
  },
  deleteSchemaEditorTable: (projectId: string, table: string, datasourceId?: string) => {
    const params = new URLSearchParams();
    if (datasourceId) params.set('datasource_id', datasourceId);
    params.set('table', table);
    return request<{ deleted: string }>(
      `/api/v1/projects/${projectId}/schema-editor/tables?${params.toString()}`,
      { method: 'DELETE' }
    );
  },
  listSchemaEdits: (projectId: string, datasourceId?: string, limit?: number) => {
    const params = new URLSearchParams();
    if (datasourceId) params.set('datasource_id', datasourceId);
    if (limit) params.set('limit', String(limit));
    const qs = params.toString();
    return request<SchemaEditsResponse>(
      `/api/v1/projects/${projectId}/schema-editor/edits${qs ? '?' + qs : ''}`
    );
  },

  // Discovery
  //
  // min_steps: optional floor on exploration steps before the agent will
  // accept a "done" signal from the LLM. Omitted → server applies default
  // (60% of max_steps). 0 → explicitly disabled. > max_steps → 400 error.
  // Recommended for reasoning models (Qwen3, DeepSeek-R1, GPT-OSS) that
  // tend to terminate exploration too early.
  triggerDiscovery: (projectId: string, options?: { areas?: string[]; max_steps?: number; min_steps?: number }) =>
    request<{ status: string; message: string; run_id?: string }>(`/api/v1/projects/${projectId}/discover`, {
      method: 'POST',
      body: options ? JSON.stringify(options) : undefined,
    }),
  getRun: (runId: string) =>
    request<DiscoveryRunStatus>(`/api/v1/runs/${runId}`),
  cancelRun: (runId: string) =>
    request<{ status: string; message: string }>(`/api/v1/runs/${runId}`, { method: 'DELETE' }),
  // resumeRun restarts a FAILED run from its last exploration checkpoint,
  // re-entering the same run id: the agent replays the steps already
  // executed instead of re-querying them, and a run that died after
  // exploration finished goes straight to analysis.
  //
  // 409 is a real answer here, not a bug — the checkpoint expired, the run
  // is not in a resumable status, or another request got there first. The
  // caller should surface the server's message verbatim.
  resumeRun: (runId: string) =>
    request<{ status: string; run_id: string; attempt: number }>(`/api/v1/runs/${runId}/resume`, {
      method: 'POST',
    }),
  // pauseRun asks a running discovery to stop cooperatively so it can be
  // resumed later. The counterpart to cancelRun, not a variant of it: cancel
  // is a terminal hard kill that deletes the run's checkpoints, while this
  // lets the run finish its current step, keep that step's checkpoint and
  // land in "paused".
  //
  // 202 means the request was RECORDED, not that the run has stopped — the
  // agent honours it at its next checkpointed seam, which can be minutes
  // away while an LLM call or a warehouse query finishes. The run stays
  // "running" until then, with pause_requested_at set.
  //
  // 409 is a real answer: the run is not active, it is already past the point
  // where stopping is free (the phase is named in the message), or a pause is
  // already pending. Surface the server's message verbatim.
  pauseRun: (runId: string) =>
    request<{ status: string; run_id: string; attempt: number; pause_deadline_at?: string }>(
      `/api/v1/runs/${runId}/pause`,
      { method: 'POST' },
    ),
  // discardRun throws away a terminal run an operator is done with: it stops
  // representing the project (the status endpoint answers with the newest run
  // whatever its status, so a failed one stayed pinned there) and can no
  // longer be resumed. The run, its error and its step history remain
  // readable — this is not a delete.
  //
  // 409 is a real answer: the run is still active (cancel it first), it
  // produced a discovery, or someone discarded it already. Surface the
  // server's message verbatim.
  discardRun: (runId: string) =>
    request<{ status: string; run_id: string }>(`/api/v1/runs/${runId}/discard`, {
      method: 'POST',
    }),
  // getDebugLogs returns the lean projection of `discovery_debug_logs` the
  // agent writes for a run. The "since" arg is the ISO timestamp of the
  // newest entry already rendered — the UI passes it on each poll so the
  // server only returns what's new, making the tailing panel idempotent.
  getDebugLogs: (runId: string, since?: string, limit?: number) => {
    const params = new URLSearchParams();
    if (since) params.set('since', since);
    if (limit) params.set('limit', String(limit));
    const qs = params.toString();
    return request<DebugLogEntry[]>(`/api/v1/runs/${runId}/debug-logs${qs ? '?' + qs : ''}`);
  },
  listDiscoveries: (projectId: string) =>
    request<DiscoveryResult[]>(`/api/v1/projects/${projectId}/discoveries`),
  getLatestDiscovery: (projectId: string) =>
    request<DiscoveryResult>(`/api/v1/projects/${projectId}/discoveries/latest`),
  getDiscoveryById: (discoveryId: string) =>
    request<DiscoveryResult>(`/api/v1/discoveries/${discoveryId}`),
  // Per-discovery split-log endpoints. The previous embedded
  // exploration_log / analysis_log / validation_log arrays were removed
  // from the DiscoveryResult document to keep it under Mongo's 16MB
  // limit; these are how the dashboard rehydrates the LLM dialog.
  listExplorationSteps: (discoveryId: string, limit?: number) => {
    const qs = limit ? `?limit=${limit}` : '';
    return request<ExplorationStep[]>(`/api/v1/discoveries/${discoveryId}/exploration-steps${qs}`);
  },
  listAnalysisSteps: (discoveryId: string) =>
    request<AnalysisLogStep[]>(`/api/v1/discoveries/${discoveryId}/analysis-steps`),
  listValidationResults: (discoveryId: string) =>
    request<ValidationLogEntry[]>(`/api/v1/discoveries/${discoveryId}/validation-results`),

  // Manual-validation jobs — enqueue / cancel / list.
  // listValidationJobs returns 0..N rows most-recent-first; the
  // dashboard router picks the most-recent non-terminal one to drive
  // the in-flight progress card.
  listValidationJobs: (discoveryId: string, docKind: ValidationDocKind, docId: string) => {
    const qs = new URLSearchParams({ doc_kind: docKind, doc_id: docId }).toString();
    return request<ValidationJob[]>(`/api/v1/discoveries/${discoveryId}/validation-jobs?${qs}`);
  },
  enqueueValidateInsight: (discoveryId: string, insightId: string) =>
    request<ValidationJob>(`/api/v1/discoveries/${discoveryId}/insights/${insightId}/validate`, { method: 'POST' }),
  enqueueValidateRecommendation: (discoveryId: string, recommendationId: string) =>
    request<ValidationJob>(`/api/v1/discoveries/${discoveryId}/recommendations/${recommendationId}/validate`, { method: 'POST' }),
  // Cancel returns a small JSON envelope ({status: "cancelled"})
  // rather than 204 — the shared request() helper rejects non-JSON
  // bodies on success, which would surface a misleading "Cancel
  // failed" toast for every successful cancel.
  cancelValidationJob: (jobId: string) =>
    request<{ status: string }>(`/api/v1/validation-jobs/${jobId}/cancel`, { method: 'POST' }),
  getRecommendationLog: (discoveryId: string) =>
    request<{ run_at: string; insight_count: number; tokens_in?: number; tokens_out?: number; duration_ms?: number; status?: string; recommendations_dropped?: number; recommendations_dropped_parse?: number; recommendations_dropped_missing_ids?: number; recommendations_dropped_unknown_id?: number; recommendations_dropped_unresolved_figures?: number; recommendation_parse_retries?: number; error?: string }>(`/api/v1/discoveries/${discoveryId}/recommendation-log`),
  // Live run-step stream. The dashboard polls with the last `id` it
  // has rendered (opaque cursor); the server returns rows strictly
  // after that id, ordered by ObjectID. ms-precision timestamps would
  // collide and silently drop rows — see services/api/database/run_step_repo.go.
  listRunSteps: (runId: string, sinceID?: string, limit?: number) => {
    const params = new URLSearchParams();
    if (sinceID) params.set('since', sinceID);
    if (limit) params.set('limit', String(limit));
    const qs = params.toString();
    return request<RunStep[]>(`/api/v1/runs/${runId}/steps${qs ? '?' + qs : ''}`);
  },
  getDiscoveryByDate: (projectId: string, date: string) =>
    request<DiscoveryResult>(`/api/v1/projects/${projectId}/discoveries/${date}`),
  getProjectStatus: (projectId: string) =>
    request<ProjectStatus>(`/api/v1/projects/${projectId}/status`),

  // Feedback. Every call answers with the finding's TargetFeedback — the
  // caller's own rating plus the totals — so a card can update both from the
  // response of the click that changed them, with no refetch.
  submitFeedback: (discoveryId: string, data: { project_id?: string; target_type: string; target_id: string; rating: string; comment?: string }) =>
    request<TargetFeedback>(`/api/v1/discoveries/${discoveryId}/feedback`, { method: 'POST', body: JSON.stringify(data) }),
  listFeedback: (discoveryId: string) =>
    request<TargetFeedback[]>(`/api/v1/discoveries/${discoveryId}/feedback`),
  // Withdraw the caller's OWN rating, addressed by target rather than by row
  // id: the server keys the delete on the caller, so this can only ever reach
  // your own.
  withdrawFeedback: (discoveryId: string, data: { target_type: string; target_id: string }) =>
    request<TargetFeedback>(`/api/v1/discoveries/${discoveryId}/feedback`, { method: 'DELETE', body: JSON.stringify(data) }),

  // Discovery clarifying questions (enterprise-backed; empty on community builds
  // where the routes 404 — callers .catch(() => []) so the panel just hides).
  listProjectQuestions: (projectId: string, opts?: { status?: string; discovery_id?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.status) qs.set('status', opts.status);
    if (opts?.discovery_id) qs.set('discovery_id', opts.discovery_id);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<DiscoveryQuestion[]>(`/api/v1/projects/${projectId}/discovery-questions${suffix}`);
  },
  answerQuestion: (projectId: string, questionId: string, data: QuestionAnswerPayload) =>
    request<DiscoveryQuestion>(`/api/v1/projects/${projectId}/discovery-questions/${questionId}/answer`, {
      method: 'POST', body: JSON.stringify(data),
    }),
  dismissQuestion: (projectId: string, questionId: string) =>
    request<DiscoveryQuestion>(`/api/v1/projects/${projectId}/discovery-questions/${questionId}/dismiss`, {
      method: 'POST',
    }),

  // Compounding discovery — evolution settings + Discovery Ledger (enterprise-
  // backed; the routes 404 on community builds, so callers .catch() and hide).
  getEvolutionSettings: (projectId: string) =>
    request<EvolutionSettings>(`/api/v1/projects/${projectId}/discovery-evolution`),
  updateEvolutionSettings: (
    projectId: string,
    data: { evolution_mode: EvolutionMode; frontier_policy: FrontierPolicy; max_findings?: number },
  ) =>
    request<EvolutionSettings>(`/api/v1/projects/${projectId}/discovery-evolution`, {
      method: 'PUT', body: JSON.stringify(data),
    }),
  getLedger: (projectId: string) =>
    request<LedgerView>(`/api/v1/projects/${projectId}/discovery-ledger`),
  // The investigation graph. Bounded by the most recent N runs server-side;
  // `runs` / `since` narrow it further on a long-lived project.
  getLedgerGraph: (projectId: string, opts?: { runs?: number; since?: string }) => {
    const params = new URLSearchParams();
    if (opts?.runs) params.set('runs', String(opts.runs));
    if (opts?.since) params.set('since', opts.since);
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return request<LedgerGraph>(`/api/v1/projects/${projectId}/discovery-ledger/graph${suffix}`);
  },
  listPackProposals: (projectId: string, status?: string) => {
    const suffix = status ? `?status=${encodeURIComponent(status)}` : '';
    return request<PackProposal[]>(`/api/v1/projects/${projectId}/discovery-ledger/proposals${suffix}`);
  },
  decidePackProposal: (projectId: string, proposalId: string, action: 'approve' | 'reject' | 'revert') =>
    request<PackProposal>(
      `/api/v1/projects/${projectId}/discovery-ledger/proposals/${proposalId}/${action}`,
      { method: 'POST' },
    ),

  // Pricing
  getPricing: () => request<Pricing>('/api/v1/pricing'),
  updatePricing: (pricing: Pricing) =>
    request<Pricing>('/api/v1/pricing', { method: 'PUT', body: JSON.stringify(pricing) }),

  // Secrets (per-project)
  setSecret: (projectId: string, key: string, value: string) =>
    request<{ key: string; masked: string; status: string }>(`/api/v1/projects/${projectId}/secrets/${key}`, {
      method: 'PUT', body: JSON.stringify({ value }),
    }),
  listSecrets: (projectId: string) =>
    request<SecretEntryResponse[]>(`/api/v1/projects/${projectId}/secrets`),

  // Connection testing
  testWarehouse: (projectId: string) =>
    request<TestConnectionResult>(`/api/v1/projects/${projectId}/test/warehouse`, { method: 'POST' }),
  // Tests a connection that is not saved yet: the details as typed, and the
  // credential (empty keeps the saved one). Nothing is saved; the agent reads
  // the details from a short-lived record the API deletes right after.
  testWarehouseCandidate: (projectId: string, candidate: WarehouseCandidate) =>
    request<TestConnectionResult>(`/api/v1/projects/${projectId}/test/warehouse`, {
      method: 'POST', body: JSON.stringify(candidate),
    }),
  // The schemas the account can read, for a connection saved or not.
  // `supported` is false for a source that cannot list them.
  listWarehouseSchemas: (projectId: string, candidate?: WarehouseCandidate) =>
    request<WarehouseSchemasResult>(`/api/v1/projects/${projectId}/warehouse/schemas`, {
      method: 'POST', ...(candidate ? { body: JSON.stringify(candidate) } : {}),
    }),
  testLLM: (projectId: string) =>
    request<TestConnectionResult>(`/api/v1/projects/${projectId}/test/llm`, { method: 'POST' }),
  // Tests ONE layer's provider entry and model. The layer is omitted for the
  // default, which is what every shipped agent image understands — a
  // per-layer test against an older image degrades to the default rather
  // than failing on an unknown flag.
  testLLMLayer: (projectId: string, layer: string) =>
    request<TestConnectionResult>(
      `/api/v1/projects/${projectId}/test/llm?layer=${encodeURIComponent(layer)}`,
      { method: 'POST' },
    ),
  testEmbedding: (projectId: string) =>
    request<TestConnectionResult>(`/api/v1/projects/${projectId}/test/embedding`, { method: 'POST' }),
  testBlurbLLM: (projectId: string) =>
    request<TestConnectionResult>(`/api/v1/projects/${projectId}/test/blurb-llm`, { method: 'POST' }),

  // Embedding providers
  listEmbeddingProviders: () => request<EmbeddingProviderMeta[]>('/api/v1/providers/embedding'),
  // Live-list parity with LLM: the dashboard's shared "Load models"
  // phase hits this endpoint with user-entered credentials. Response
  // merges shipped catalog + live-upstream rows — see
  // writeEmbeddingLiveModelsResponse on the API side.
  listLiveEmbeddingModels: (providerID: string, config: Record<string, string>) =>
    request<EmbeddingLiveModelsResponse>(
      `/api/v1/providers/embedding/${encodeURIComponent(providerID)}/models/live`,
      { method: 'POST', body: JSON.stringify({ config }) }
    ),
  listLiveEmbeddingModelsForProject: (projectID: string) =>
    request<EmbeddingLiveModelsResponse>(
      `/api/v1/projects/${encodeURIComponent(projectID)}/providers/embedding/models/live`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  // Vector search
  searchInsights: (projectId: string, req: SearchRequest) =>
    request<SearchResponse>(`/api/v1/projects/${projectId}/search`, { method: 'POST', body: JSON.stringify(req) }),
  crossProjectSearch: (req: CrossProjectSearchRequest) =>
    request<SearchResponse>('/api/v1/search', { method: 'POST', body: JSON.stringify(req) }),
  askInsights: (projectId: string, req: AskRequest) =>
    request<AskResponse>(`/api/v1/projects/${projectId}/ask`, { method: 'POST', body: JSON.stringify(req) }),
  // LLM-generated starter questions for an insight / recommendation. Enterprise
  // route; returns { questions: [] } (or 404 → caught by the caller) when the
  // feature is unavailable, so the UI simply renders no chips.
  getAskSuggestions: (projectId: string, body: { type: string; id: string }) =>
    request<AskSuggestionsResponse>(`/api/v1/projects/${projectId}/ask/suggestions`, { method: 'POST', body: JSON.stringify(body) }),

  // Standalone insights & recommendations (denormalized collections)
  listStandaloneInsights: (projectId: string, limit = 50, offset = 0) =>
    request<StandaloneInsight[]>(`/api/v1/projects/${projectId}/insights?limit=${limit}&offset=${offset}`),
  getStandaloneInsight: (projectId: string, insightId: string) =>
    request<StandaloneInsight>(`/api/v1/projects/${projectId}/insights/${insightId}`),
  listStandaloneRecommendations: (projectId: string, limit = 50, offset = 0) =>
    request<StandaloneRecommendation[]>(`/api/v1/projects/${projectId}/recommendations?limit=${limit}&offset=${offset}`),
  getStandaloneRecommendation: (projectId: string, recId: string) =>
    request<StandaloneRecommendation>(`/api/v1/projects/${projectId}/recommendations/${recId}`),

  // Search history
  listSearchHistory: (projectId: string, limit = 20) =>
    request<SearchHistoryEntry[]>(`/api/v1/projects/${projectId}/search/history?limit=${limit}`),

  // Ask sessions (conversations). seed scopes the list to prior conversations
  // launched from one insight / recommendation ("previous conversations about
  // this item").
  // surface scopes the list to one conversation surface; omitted means Ask,
  // which is every session this endpoint has ever returned.
  listAskSessions: (projectId: string, limit = 20, seed?: { type: string; id: string }, surface?: string) => {
    const q = new URLSearchParams({ limit: String(limit) });
    if (seed) { q.set('seed_type', seed.type); q.set('seed_id', seed.id); }
    if (surface) q.set('surface', surface);
    return request<AskSession[]>(`/api/v1/projects/${projectId}/ask/sessions?${q.toString()}`);
  },
  getAskSession: (projectId: string, sessionId: string) =>
    request<AskSession>(`/api/v1/projects/${projectId}/ask/sessions/${sessionId}`),
  deleteAskSession: (projectId: string, sessionId: string) =>
    request<{ status: string }>(`/api/v1/projects/${projectId}/ask/sessions/${sessionId}`, { method: 'DELETE' }),

  // Bookmark lists
  listBookmarkLists: (projectId: string) =>
    request<BookmarkList[]>(`/api/v1/projects/${projectId}/lists`),
  createBookmarkList: (projectId: string, data: { name: string; description?: string; color?: string }) =>
    request<BookmarkList>(`/api/v1/projects/${projectId}/lists`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getBookmarkList: (projectId: string, listId: string) =>
    request<BookmarkListWithItems>(`/api/v1/projects/${projectId}/lists/${listId}`),
  updateBookmarkList: (projectId: string, listId: string, data: Partial<Pick<BookmarkList, 'name' | 'description' | 'color'>>) =>
    request<BookmarkList>(`/api/v1/projects/${projectId}/lists/${listId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteBookmarkList: (projectId: string, listId: string) =>
    request<{ status: string }>(`/api/v1/projects/${projectId}/lists/${listId}`, { method: 'DELETE' }),

  // Bookmarks within a list
  addBookmark: (projectId: string, listId: string, data: { discovery_id?: string; target_type: 'insight' | 'recommendation'; target_id: string; note?: string }) =>
    request<Bookmark>(`/api/v1/projects/${projectId}/lists/${listId}/items`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  removeBookmark: (projectId: string, listId: string, bookmarkId: string) =>
    request<{ status: string }>(`/api/v1/projects/${projectId}/lists/${listId}/items/${bookmarkId}`, {
      method: 'DELETE',
    }),
  // Which of this user's lists contain a given target? Powers the
  // "Add to list" menu's checkmark state and the bookmark icon's fill state.
  listsContaining: (projectId: string, targetType: 'insight' | 'recommendation', targetId: string) =>
    request<string[]>(`/api/v1/projects/${projectId}/bookmarks?target_type=${encodeURIComponent(targetType)}&target_id=${encodeURIComponent(targetId)}`),

  // Read state
  markRead: (projectId: string, targetType: 'insight' | 'recommendation', targetId: string) =>
    request<{ target_id: string; read_at: string }>(`/api/v1/projects/${projectId}/reads`, {
      method: 'POST',
      body: JSON.stringify({ target_type: targetType, target_id: targetId }),
    }),
  markUnread: (projectId: string, targetType: 'insight' | 'recommendation', targetId: string) =>
    request<{ status: string }>(`/api/v1/projects/${projectId}/reads`, {
      method: 'DELETE',
      body: JSON.stringify({ target_type: targetType, target_id: targetId }),
    }),
  listReadIDs: (projectId: string, targetType: 'insight' | 'recommendation') =>
    request<string[]>(`/api/v1/projects/${projectId}/reads?target_type=${encodeURIComponent(targetType)}`),
};
// build trigger 20260319111744
// coverage trigger


