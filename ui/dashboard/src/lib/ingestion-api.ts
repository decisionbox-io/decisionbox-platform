// Enterprise API client for the File Ingestion feature (Data Sources → Files).
//
//   POST   /api/v1/projects/{id}/ingestion                        create session
//   GET    /api/v1/projects/{id}/ingestion                        session status
//   POST   /api/v1/projects/{id}/ingestion/files                  upload a file
//   PATCH  /api/v1/projects/{id}/ingestion/files/{fileId}         change how a csv/xlsx is read
//   GET    /api/v1/projects/{id}/ingestion/files/{fileId}/preview first rows, as they will be read
//   DELETE /api/v1/projects/{id}/ingestion/files/{fileId}         remove a file
//   POST   /api/v1/projects/{id}/ingestion/run                    queue the pipeline
//   POST   /api/v1/projects/{id}/ingestion/clarifications/{qid}   answer a question
//   POST   /api/v1/projects/{id}/ingestion/discover               trigger discovery
//
// Mirrors the request/response conventions of sources-api.ts (responses are
// wrapped in {"data": ...}; errors are {"error": "..."}).

const API_BASE = '';

// IngestionState matches session.State in the backend.
export type IngestionState =
  | 'uploading'
  | 'queued'
  | 'reading'
  | 'loading'
  | 'verifying'
  | 'indexing'
  | 'ready'
  | 'failed';

export type FileClass = '' | 'data' | 'knowledge_base' | 'drop';

export type FileStatus =
  | 'pending'
  | 'classified'
  | 'loaded'
  | 'indexed'
  | 'dropped'
  | 'failed';

export interface SessionFile {
  id: string;
  name: string;
  type: string;
  size_bytes: number;
  content_hash: string;
  uploaded_by: string;
  status: FileStatus;
  class?: FileClass;
  error?: string;
  uploaded_at: string;
  // What the sandbox's checks found about the file, in plain words.
  notes?: string[];
  // The load that first built the file into the warehouse; unset until then.
  load_id?: string;
}

export interface TableResult {
  name: string;
  role: string;
  description: string;
  rows: number;
}

// One total from the files compared with the loaded rows.
export interface CheckResult {
  description: string;
  file: string;
  sheet?: string;
  cell: string;
  expected: string;
  actual: string;
  ok: boolean;
  problem?: string;
}

// How a load met the live warehouse.
export interface Verdict {
  kind: 'append' | 'replace_slice' | 'add_tables' | 'rebuild';
  explanation: string;
}

// What the last load built (or found, when it failed).
export interface IngestionResult {
  verdict?: Verdict;
  summary: string;
  tables: TableResult[] | null;
  checks: CheckResult[] | null;
  assumptions: string[] | null;
  no_totals?: string[];
  review?: { ok: boolean; problems?: string[] };
  model: string;
}

export interface IngestionSession {
  id: string;
  project_id: string;
  schema: string;
  state: IngestionState;
  error?: string;
  files: SessionFile[];
  result?: IngestionResult;
  // Set when the last load can be undone.
  undo_load_id?: string;
  action?: '' | 'rebuild' | 'undo';
  rows_loaded: number;
  created_at: string;
  updated_at: string;
}

export interface IngestionLoad {
  id: string;
  action?: '' | 'rebuild' | 'undo';
  status: 'running' | 'ready' | 'failed' | 'undone';
  // null for a load that failed before it knew its files.
  files: { id: string; name: string; new: boolean }[] | null;
  result?: IngestionResult;
  rows: number;
  error?: string;
  started_at: string;
  finished_at?: string;
}

export interface DiscoverResult {
  run_id?: string;
  status?: string;
}

// PROCESSING_STATES are the states the worker actively advances through; the
// wizard polls while the session is in one of them.
export const PROCESSING_STATES: IngestionState[] = [
  'queued',
  'reading',
  'loading',
  'verifying',
  'indexing',
];

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: { ...headers, ...(options?.headers as Record<string, string>) },
    });
  } catch (err) {
    throw new Error(
      `Cannot connect to DecisionBox API. Make sure the API is running. ` +
        `Original error: ${(err as Error).message}`,
    );
  }
  if (res.status === 204) {
    return undefined as T;
  }
  // Guard against non-JSON bodies before parsing — a plain-text "404 page not
  // found" (routes unregistered when the feature is off) would otherwise surface
  // a cryptic JSON-parse error. Return a clear HTTP error; capability()/get()
  // below still key off the "404" substring in the message.
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    const text = (await res.text()).trim();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} at ${path}${text ? `: ${text.slice(0, 200)}` : ''}`);
    }
    throw new Error(`Unexpected non-JSON response (HTTP ${res.status}) from ${path}`);
  }
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json.error || `API error: ${res.status}`);
  }
  return (json.data ?? json) as T;
}

export const ingestionApi = {
  // capability reports whether file ingestion is available on this deployment
  // (env flag on AND license entitled). The dashboard hides the "Upload files"
  // creation option and the wizard's files data-source segment when false, so
  // a disabled deployment never offers a flow that dead-ends at a 404. Any
  // error (route absent when the plugin isn't registered, network) → false.
  capability: async (): Promise<boolean> => {
    try {
      const r = await request<{ enabled: boolean }>(`/api/v1/file-ingestion/capability`);
      return Boolean(r?.enabled);
    } catch {
      return false;
    }
  },

  // get returns the project's session, or null when none has been started yet.
  get: async (projectId: string): Promise<IngestionSession | null> => {
    try {
      return await request<IngestionSession>(`/api/v1/projects/${projectId}/ingestion`);
    } catch (err) {
      if ((err as Error).message.includes('404') || (err as Error).message.includes('no ingestion session')) {
        return null;
      }
      throw err;
    }
  },

  create: (projectId: string) =>
    request<IngestionSession>(`/api/v1/projects/${projectId}/ingestion`, { method: 'POST' }),

  uploadFile: (projectId: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return request<IngestionSession>(`/api/v1/projects/${projectId}/ingestion/files`, {
      method: 'POST',
      body: fd,
    });
  },

  removeFile: (projectId: string, fileId: string) =>
    request<IngestionSession>(`/api/v1/projects/${projectId}/ingestion/files/${fileId}`, {
      method: 'DELETE',
    }),

  run: (projectId: string, opts?: { rebuild?: boolean }) =>
    request<IngestionSession>(`/api/v1/projects/${projectId}/ingestion/run`, {
      method: 'POST',
      body: opts?.rebuild ? JSON.stringify({ rebuild: true }) : undefined,
    }),

  undo: (projectId: string) =>
    request<IngestionSession>(`/api/v1/projects/${projectId}/ingestion/undo`, { method: 'POST' }),

  loads: (projectId: string) => request<IngestionLoad[]>(`/api/v1/projects/${projectId}/ingestion/loads`),

  discover: (projectId: string) =>
    request<DiscoverResult>(`/api/v1/projects/${projectId}/ingestion/discover`, { method: 'POST' }),
};
