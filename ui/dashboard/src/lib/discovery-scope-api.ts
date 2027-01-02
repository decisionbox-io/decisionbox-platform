// Enterprise API client for the discovery-scope feature.
//
//   GET  /api/v1/projects/{id}/discovery-scope
//   PUT  /api/v1/projects/{id}/discovery-scope
//   GET  /api/v1/projects/{id}/schema-cache/tables?source=warehouse  (community)

const API_BASE = '';

export type ScopeMode = 'allow' | 'deny' | 'none';

export interface DiscoveryScope {
  project_id: string;
  // warehouse_id names the datasource this scope belongs to. Empty/absent means
  // the project's primary datasource (legacy single-warehouse projects).
  warehouse_id?: string;
  mode: ScopeMode;
  tables: string[];
  updated_by?: string;
  updated_at: string;
  created_at: string;
}

export interface PutDiscoveryScopeRequest {
  mode: ScopeMode;
  tables: string[];
  // warehouse_id targets a specific datasource; omitted/empty = primary.
  warehouse_id?: string;
}

// warehouseQuery builds the ?warehouse_id= suffix for a datasource-scoped
// request. Empty/undefined (the primary) yields no suffix so the single-
// warehouse calls are byte-identical to before.
function warehouseQuery(warehouseId?: string): string {
  return warehouseId ? `?warehouse_id=${encodeURIComponent(warehouseId)}` : '';
}

// TableSource picks which catalogue the table-list endpoint answers from.
// 'index' is the server default — the project's schema cache, falling back to a
// live enumeration only while that cache is empty. 'warehouse' always
// enumerates the warehouse. The scope picker needs 'warehouse': the scope is
// applied when the index is built, so on a scoped project the index holds
// exactly the current scope and an index-sourced picker can only ever offer the
// tables already in it.
export type TableSource = 'index' | 'warehouse';

// TableListing is one enumeration's outcome.
export interface TableListing {
  // tables is the qualified names the catalogue reported.
  tables: string[];
  // unlistedDatasets names the datasets the enumeration could not read. The
  // server skips those and still succeeds on the strength of the others —
  // blanking a usable picker over one unreadable schema would be worse — so
  // this is the only way to tell a complete catalogue from a partial one. It is
  // empty for a complete listing (the field is omitted on the wire).
  unlistedDatasets: string[];
}

// tablesQuery builds the query string for the table-list endpoint. Only the
// parameters that were actually asked for are emitted, so a primary-datasource
// index-sourced call is byte-identical to the no-parameter request.
function tablesQuery(warehouseId?: string, source?: TableSource): string {
  const params = new URLSearchParams();
  if (warehouseId) params.set('warehouse_id', warehouseId);
  if (source) params.set('source', source);
  const q = params.toString();
  return q ? `?${q}` : '';
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body && typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: { ...headers, ...(options?.headers as Record<string, string>) },
    });
  } catch (err) {
    throw new Error(`Cannot connect to DecisionBox API. Original error: ${(err as Error).message}`);
  }
  if (res.status === 204) return undefined as T;
  // Parse defensively: an error body is not always JSON. An ingress or router
  // that times out the warehouse enumeration answers with its own HTML 504,
  // and calling res.json() on that throws a parser error — which is what the
  // picker would then show the operator instead of the gateway timeout that
  // actually happened. Checked by status rather than content-type, which some
  // proxies omit.
  let body: { error?: string; data?: unknown } | null = null;
  let unparseable = false;
  try {
    body = await res.json();
  } catch {
    unparseable = true;
  }
  if (!res.ok) {
    const status = res.statusText ? `${res.status} ${res.statusText}` : `${res.status}`;
    throw new Error(body?.error || `API error: ${status}`);
  }
  // A 2xx we can't parse is a different problem, and silently returning nothing
  // would hide it.
  if (unparseable) {
    throw new Error(`API returned an unreadable response (HTTP ${res.status})`);
  }
  return ((body?.data ?? body) as T);
}

export const discoveryScopeApi = {
  // get returns the datasource's scope (empty warehouseId = primary). The
  // server returns a zero-mode scope when no save has happened yet, so the
  // dashboard never has to special-case 404.
  get: (projectId: string, warehouseId?: string) =>
    request<DiscoveryScope>(
      `/api/v1/projects/${projectId}/discovery-scope${warehouseQuery(warehouseId)}`,
    ),

  // put upserts the datasource's scope. warehouseId targets a specific
  // datasource; the id is sent in the body (the server reads body then query)
  // AND the query so either wiring works. Empty = primary.
  put: (projectId: string, body: PutDiscoveryScopeRequest, warehouseId?: string) =>
    request<DiscoveryScope>(
      `/api/v1/projects/${projectId}/discovery-scope${warehouseQuery(warehouseId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(warehouseId ? { ...body, warehouse_id: warehouseId } : body),
      },
    ),

  // listAvailableTables returns a datasource's qualified table names (empty
  // warehouseId = primary), one entry per dataset.table, plus the datasets the
  // enumeration could not read. The discovery-scope page passes the names into
  // the panel as allTables so the user picks from real names rather than
  // typing them.
  //
  // source selects the catalogue; the scope page passes 'warehouse' so the
  // picker offers the whole warehouse and a scope can be widened, not just
  // narrowed. With 'warehouse' the server reports a failed enumeration (503)
  // instead of degrading to the indexed set — the caller must surface that
  // rather than render a silently narrowed picker. Omitted, the server's
  // default applies: the indexed set, with a live enumeration only before the
  // first index.
  listAvailableTables: async (
    projectId: string,
    warehouseId?: string,
    source?: TableSource,
  ): Promise<TableListing> => {
    const r = await request<{ tables?: string[]; unlisted_datasets?: string[] }>(
      `/api/v1/projects/${projectId}/schema-cache/tables${tablesQuery(warehouseId, source)}`,
    );
    return { tables: r?.tables ?? [], unlistedDatasets: r?.unlisted_datasets ?? [] };
  },
};

// effectiveTables computes the dashboard preview locally so the user
// sees the result before saving. Mirrors the Go-side
// discoveryscope.Scope.Effective().
export function effectiveTables(mode: ScopeMode, tables: string[], all: string[]): string[] {
  if (mode === 'none' || tables.length === 0) return [...all];
  const listed = new Set(tables);
  if (mode === 'allow') return all.filter((t) => listed.has(t));
  return all.filter((t) => !listed.has(t));
}
