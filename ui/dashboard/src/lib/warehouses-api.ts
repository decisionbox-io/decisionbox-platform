// Multi-warehouse (data source) management API client + helpers.
//
// Lives in the enterprise overlay: multi-warehouse management is an
// enterprise-only feature. The wire shape mirrors the enterprise HTTP
// handler mounted at /api/data-sources/projects/{id}. Credentials are
// written server-side (passed in the request body), so this client
// never touches the secret store directly.

import { Project, ProjectPrompts, ProviderMeta, WarehouseConfig } from '@/lib/api';

// WarehouseCard is the structured "what this warehouse holds" summary
// used as the primary routing signal (design §5.5.2). Authored here in
// the Data Sources UI and auto-filled by a packgen summarisation pass.
export interface WarehouseCard {
  subject_areas?: string[];
  key_entities?: string[];
  key_metrics?: string[];
}

// Warehouse is a single data source attached to a project — not
// necessarily a SQL one. Extends the community WarehouseConfig (provider /
// datasets / filter / config) with the multi-warehouse fields: a stable id,
// human label, routing description + card, and an optional per-warehouse
// domain-pack binding.
export interface Warehouse extends WarehouseConfig {
  id: string;
  label?: string;
  description?: string;
  card?: WarehouseCard;
  domain?: string;
}

// MultiWarehouseFields are decoded onto Project alongside the community
// fields. Community's Project type carries only the singular
// `warehouse`; callers cast to read the array form.
export interface MultiWarehouseFields {
  warehouses?: Warehouse[];
  primary_warehouse_id?: string;
}

export type MultiWarehouseProject = Project & MultiWarehouseFields;

// WarehouseListResponse is the canonical view every endpoint returns so
// the dashboard refreshes the whole panel from one response.
// credentialed_warehouse_ids lists the (normalised) ids that have a
// saved credential — resolved server-side so the UI never depends on the
// admin-only secret-list route.
export interface WarehouseListResponse {
  warehouses: Warehouse[];
  primary_warehouse_id: string;
  credentialed_warehouse_ids?: string[];
}

// WarehouseInput is the add/edit request body. `credential` is written
// server-side under the per-warehouse secret key and never persisted on
// the project document; `set_primary` promotes this warehouse in the
// same write.
export interface WarehouseInput {
  label?: string;
  description?: string;
  card?: WarehouseCard;
  domain?: string;
  provider: string;
  project_id?: string;
  datasets: string[];
  location?: string;
  filter_field?: string;
  filter_value?: string;
  config?: Record<string, string>;
  credential?: string;
  set_primary?: boolean;
}

export const DEFAULT_WAREHOUSE_ID = 'default';
const LEGACY_CREDENTIALS_KEY = 'warehouse-credentials';

// request mirrors the packgen-api helper: Next.js middleware proxies
// /api/* to the API server, and the server wraps payloads in a
// { data } / { error } envelope.
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  if (!res.ok) {
    let body: { error?: string } = {};
    try { body = await res.json(); } catch { /* fall through */ }
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  const data = await res.json();
  return data.data as T;
}

export const warehousesApi = {
  /** Lists the project's effective warehouses (materialised
   * warehouses[] or the synthesised legacy default) + the primary id. */
  list: (projectId: string) =>
    request<WarehouseListResponse>(`/api/data-sources/projects/${projectId}`),
  /** Adds a warehouse. Gated on the per-deployment data-source cap
   * (402 when the cap is reached). The first add on a single-warehouse
   * project migrates the legacy warehouse into warehouses[]. */
  add: (projectId: string, body: WarehouseInput) =>
    request<WarehouseListResponse>(
      `/api/data-sources/projects/${projectId}`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  /** Replaces an existing warehouse's configuration (id is immutable). */
  edit: (projectId: string, warehouseId: string, body: WarehouseInput) =>
    request<WarehouseListResponse>(
      `/api/data-sources/projects/${projectId}/${encodeURIComponent(warehouseId)}`,
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  /** Removes a warehouse (rejected when it is the only data source). */
  remove: (projectId: string, warehouseId: string) =>
    request<WarehouseListResponse>(
      `/api/data-sources/projects/${projectId}/${encodeURIComponent(warehouseId)}`,
      { method: 'DELETE' },
    ),
  /** Promotes a warehouse to the project's primary datasource. */
  setPrimary: (projectId: string, warehouseId: string) =>
    request<WarehouseListResponse>(
      `/api/data-sources/projects/${projectId}/${encodeURIComponent(warehouseId)}/primary`,
      { method: 'POST' },
    ),
  /** Health-checks a SPECIFIC datasource (not just the primary). Uses the
   * community test endpoint's warehouse_id query param, so it works for
   * secondaries too. */
  test: (projectId: string, warehouseId: string) =>
    request<TestConnectionResult>(
      `/api/v1/projects/${projectId}/test/warehouse?warehouse_id=${encodeURIComponent(warehouseId)}`,
      { method: 'POST' },
    ),
  /** Reads a SECONDARY datasource's own discovery prompts
   * (warehouses[<id>].prompts), falling back to the project-level baseline
   * when it has none. The primary uses the community api.getPrompts. */
  getPrompts: (projectId: string, warehouseId: string) =>
    request<ProjectPrompts>(
      `/api/data-sources/projects/${projectId}/${encodeURIComponent(warehouseId)}/prompts`,
    ),
  /** Writes a SECONDARY datasource's own discovery prompts (positional —
   * never rewrites the warehouses[] array). */
  updatePrompts: (projectId: string, warehouseId: string, prompts: ProjectPrompts) =>
    request<ProjectPrompts>(
      `/api/data-sources/projects/${projectId}/${encodeURIComponent(warehouseId)}/prompts`,
      { method: 'PUT', body: JSON.stringify(prompts) },
    ),
  /** What an enrichment-only datasource can be correlated with each of the
   * project's anchoring datasources on. Answered from what the last index run
   * recorded, so it is empty (indexed: false) until the project has been
   * indexed. */
  bindings: (projectId: string, warehouseId: string) =>
    request<BindingsResponse>(
      `/api/data-sources/projects/${projectId}/${encodeURIComponent(warehouseId)}/bindings`,
    ),
  /** Records what a person decided about one pairing. Upserts on the logical
   * identity (field + anchor), so pressing confirm twice is one decision. */
  curateBinding: (projectId: string, warehouseId: string, decision: BindingDecision) =>
    request<BindingOverride>(
      `/api/data-sources/projects/${projectId}/${encodeURIComponent(warehouseId)}/bindings`,
      { method: 'POST', body: JSON.stringify(decision) },
    ),
  /** Clears a decision, putting the pairing back to whatever detection says. */
  clearBinding: (projectId: string, warehouseId: string, bindingId: string) =>
    request<{ id: string }>(
      `/api/data-sources/projects/${projectId}/${encodeURIComponent(warehouseId)}/bindings/${encodeURIComponent(bindingId)}`,
      { method: 'DELETE' },
    ),
  /** Both sides' indexed names, for declaring a pairing detection cannot find.
   * Its own call rather than part of the report: a property offers ~200
   * dimensions and a warehouse every column of every table, and the report is
   * rendered for every datasource on the page. */
  bindingFields: (projectId: string, warehouseId: string, anchorId: string) =>
    request<BindingFields>(
      `/api/data-sources/projects/${projectId}/${encodeURIComponent(warehouseId)}/bindings/fields`
      + `?anchor_id=${encodeURIComponent(anchorId)}`,
    ),
};

/** How finely two datasources can be correlated, finest first. */
export type BindingGrain =
  | 'transaction' | 'record' | 'customer' | 'campaign' | 'page' | 'aggregate' | 'none';

export interface BindingColumn {
  table: string;
  name: string;
}

export interface BindingCandidate {
  family: string;
  grain: BindingGrain;
  source_fields: string[];
  anchor_columns: BindingColumn[];
  /** A person checked that the two sides really hold the same values. */
  confirmed?: boolean;
  /** A person declared this pairing; detection never proposed it. */
  manual?: boolean;
  /** Who decided, and when. Read against the list the candidate is in:
   * whoever confirmed it, or in `rejected`, whoever struck it out. */
  decided_by?: string;
  decided_at?: string;
  /** The decision that produced or annotated this row, so it can be cleared
   * exactly. A row carrying one is always about a single source field. */
  decision_id?: string;
}

/** What a person decided about one pairing. */
export type BindingState = 'confirmed' | 'rejected' | 'manual';

export interface BindingOverride {
  id: string;
  source_field: string;
  anchor_columns?: BindingColumn[];
  state: BindingState;
  grain?: BindingGrain;
  author?: string;
  updated_at?: string;
  /** The two sides this decision names are no longer both in the index, so it
   * no longer applies and wants re-confirming. */
  stale?: boolean;
}

/** The body of a curation request. `grain` belongs to a declared pairing only;
 * a confirmation takes the detected candidate's own grain. */
export interface BindingDecision {
  anchor_id: string;
  source_field: string;
  anchor_columns: BindingColumn[];
  state: BindingState;
  grain?: BindingGrain;
}

export interface BindingReport {
  grain?: BindingGrain;
  candidates?: BindingCandidate[];
  /** Pairings a person struck out. Kept apart from `candidates` so nothing
   * that reads that list treats a rejection as a usable key. */
  rejected?: BindingCandidate[];
  /** Decisions whose two sides no longer both exist in the index. */
  stale?: BindingOverride[];
  summary?: string;
}

/** What this datasource can be correlated with ONE anchoring datasource on. */
export interface AnchorReport {
  anchor_id: string;
  anchor_label?: string;
  /** False when this anchor has not been indexed under its current
   * configuration. The report is empty then, and must NOT be read as
   * "no key exists". */
  indexed: boolean;
  report: BindingReport;
  message: string;
}

export interface BindingsResponse {
  /** False when the datasource can carry the project on its own, so it needs
   * no shared key to be worth having. */
  applicable: boolean;
  /** True when at least one anchor produced a real report. One anchor indexed
   * and another not is still a real answer about the first. */
  indexed: boolean;
  datasource_id: string;
  datasource_label?: string;
  /** One entry per datasource that can carry the project, in project order. */
  anchors?: AnchorReport[];
  message: string;
}

/** Both sides' indexed names, for the declare-a-pairing form. */
export interface BindingFields {
  source_fields: string[];
  anchor_columns: Record<string, string[]>;
}

export interface TestConnectionResult {
  success: boolean;
  provider?: string;
  error?: string;
  datasets?: string[];
}

// normId normalises an empty warehouse id to the reserved default,
// matching the Go accessors so '' and 'default' compare equal.
// requiresDataset reports whether a data source of this provider's type has
// to name a dataset before it can be saved.
//
// A dataset is where a table-shaped source's tables live. A cube has no
// tables and therefore nothing to name, and demanding one leaves it
// unaddable through the only route that can attach a second data source —
// which is the whole point of that route. This mirrors the server's
// warehouse.RequiresDataset, which reads the same declared shape.
//
// Read from the SHAPE, not from whether the provider happens to declare a
// dataset config field. That proxy is already wrong in the other direction:
// redshift declares its dataset field optional while the server still
// requires one, so a form keyed on the field would stop asking and hand the
// user a 400 instead of a disabled button.
//
// An unknown or absent shape is table-shaped, matching the server's default:
// every source that predates the descriptor has tables, and a provider this
// build has not linked is assumed to as well.
export function requiresDataset(provider: ProviderMeta | undefined): boolean {
  return provider?.shape !== 'cube';
}

export function normId(id: string | undefined): string {
  return id ? id : DEFAULT_WAREHOUSE_ID;
}

// effectiveWarehouses mirrors the Go Project.EffectiveWarehouses()
// accessor: the materialised warehouses[] when present, else the legacy
// singular warehouse synthesised as the "default" primary, else [].
export function effectiveWarehouses(project: MultiWarehouseProject): Warehouse[] {
  if (project.warehouses && project.warehouses.length > 0) {
    return project.warehouses;
  }
  if (project.warehouse && project.warehouse.provider) {
    return [{ ...project.warehouse, id: DEFAULT_WAREHOUSE_ID }];
  }
  return [];
}

// primaryWarehouseId mirrors Go Project.PrimaryWarehouse().ID: the
// configured primary, else the first effective warehouse, else ''.
export function primaryWarehouseId(project: MultiWarehouseProject): string {
  const whs = effectiveWarehouses(project);
  if (whs.length === 0) return '';
  if (project.primary_warehouse_id) {
    const match = whs.find((w) => normId(w.id) === project.primary_warehouse_id);
    if (match) return normId(match.id);
  }
  return normId(whs[0].id);
}

// isManaged reports whether a project is managed through the
// multi-warehouse flow (warehouses[] materialised). Once managed, all
// warehouse edits go through the Data Sources screen, and the Settings
// warehouse tab points there instead of showing the single-warehouse
// form — matching the community API, which rejects legacy `warehouse`
// edits once warehouses[] is populated.
export function isManaged(project: MultiWarehouseProject): boolean {
  return Boolean(project.warehouses && project.warehouses.length > 0);
}

// credentialsKey mirrors Go warehouse.CredentialsKey: the primary /
// default (and empty) warehouse maps to the legacy
// "warehouse-credentials" key; any other warehouse maps to
// "warehouse-credentials-<hex(id)>". Used to match a warehouse against
// the project's saved-secret list for the "credential saved" badge.
export function credentialsKey(warehouseId: string): string {
  if (!warehouseId || warehouseId === DEFAULT_WAREHOUSE_ID) {
    return LEGACY_CREDENTIALS_KEY;
  }
  // Server-generated warehouse ids are ASCII ("wh_<[a-z0-9_]>"), so a
  // per-char byte encode matches Go's hex.EncodeToString([]byte(id))
  // without needing TextEncoder (absent in the jsdom test env).
  let hex = '';
  for (let i = 0; i < warehouseId.length; i++) {
    hex += warehouseId.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return `${LEGACY_CREDENTIALS_KEY}-${hex}`;
}
