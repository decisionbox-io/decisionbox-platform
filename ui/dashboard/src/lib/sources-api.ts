// Enterprise API client for the knowledge-sources feature.
//
// Mirrors the request/response shape of the existing slack-api.ts so the
// pattern stays consistent across enterprise integrations.

const API_BASE = '';

// `syncing` and `partial` exist only on external-storage group sources:
// `syncing` while the reconcile's children are still being ingested, `partial`
// when the sync settled but some files failed or were skipped.
export type SourceStatus =
  | 'pending'
  | 'processing'
  | 'ready'
  | 'failed'
  | 'syncing'
  | 'partial';

// SourceOrigin records the surface that created the source. Empty string is
// "legacy / unknown" — the dashboard renders no provenance badge for it.
export type SourceOrigin = '' | 'ui' | 'ask' | 'api' | 'gdrive';

export const SOURCE_TYPE_NOTE = 'note';

// SOURCE_TYPE_GDRIVE marks an external-storage group source: a named selection
// of Google Drive files/folders. It holds no content of its own — the worker
// expands it into per-file sources that the API does not list individually.
export const SOURCE_TYPE_GDRIVE = 'gdrive';

// A group source's terminal statuses, from which "Sync now" is allowed. A sync
// requested from any other status is rejected with 409.
const TERMINAL_STATUSES: readonly SourceStatus[] = ['ready', 'failed', 'partial'];

export function isGroupSource(s: Pick<Source, 'type'>): boolean {
  return s.type === SOURCE_TYPE_GDRIVE;
}

export function canSync(s: Pick<Source, 'type' | 'status'>): boolean {
  return isGroupSource(s) && TERMINAL_STATUSES.includes(s.status);
}

// MAX_NOTE_BODY_CHARS mirrors sources.MaxNoteBodyChars in the backend.
// Surfaced here so the note editor can live-validate without round-tripping.
export const MAX_NOTE_BODY_CHARS = 8000;

export const MAX_PINNED_NOTES_PER_PROJECT = 20;

// PickedItem is one selection made in a provider's native file picker.
export interface PickedItem {
  external_id: string;
  is_folder: boolean;
  name: string;
  mime_type: string;
  drive_id?: string;
  resource_key?: string;
}

// SyncCounters tallies a group source's last reconcile.
export interface SyncCounters {
  added: number;
  updated: number;
  deleted: number;
  skipped: number;
  failed: number;
}

// SyncError explains one skipped or failed file, so a group's outcome is
// diagnosable without listing its (hidden) children.
export interface SyncError {
  external_id: string;
  name: string;
  reason: string;
}

export interface Source {
  id: string;
  project_id: string;
  uploaded_by: string;
  name: string;
  type: string;
  size_bytes: number;
  mime_type: string;
  content_hash: string;
  status: SourceStatus;
  error?: string;
  page_count?: number;
  chunk_count: number;
  char_count: number;
  embedding_model?: string;
  processed_at?: string;
  created_at: string;
  updated_at: string;
  // Phase 1 (notes) fields. All zero-valued for legacy document rows.
  body?: string;
  pinned?: boolean;
  category?: string;
  origin?: SourceOrigin;
  // External-storage group-source fields. Absent on every other source type.
  connection_id?: string;
  selections?: PickedItem[];
  consent_by?: string;
  consent_at?: string;
  sync_counters?: SyncCounters;
  file_count?: number;
  last_synced_at?: string;
  last_sync_errors?: SyncError[];
}

export interface CreateExternalRequest {
  connection_id: string;
  name: string;
  selections: PickedItem[];
  consent: true;
}

export interface CreateNoteRequest {
  type: 'note';
  name: string;
  body: string;
  pinned?: boolean;
  category?: string;
}

export interface UpdateNoteRequest {
  name?: string;
  body?: string;
  pinned?: boolean;
  category?: string;
}

export interface SourceListResponse {
  sources: Source[] | null;
  limit: number;
  offset: number;
  used_bytes: number;
  max_bytes: number;
}

export interface SourceDetailResponse {
  source: Source;
  preview: string;
  preview_truncated: boolean;
  preview_max_chars: number;
}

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

  // Guard against non-JSON bodies before parsing. When a plugin's routes aren't
  // registered (e.g. knowledge-sources disabled on this deployment) the Go chi
  // router returns a plain-text "404 page not found"; calling res.json() on that
  // parses `404` then chokes on ` page not found`, surfacing the cryptic
  // "Unexpected non-whitespace character after JSON at position 4". Detect a
  // non-JSON body and surface a clear HTTP error instead.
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
  return json.data as T;
}

export const sourcesApi = {
  // capability reports whether the knowledge-sources feature is available on
  // this deployment. When SOURCES_ENABLED is off the plugin's routes aren't
  // registered and this probe 404s; any error (route absent, network) → false,
  // so the pack-gen wizard can hide the Knowledge Sources step instead of
  // mounting a panel whose fetch dead-ends on an unregistered route. Mirrors
  // ingestionApi.capability(). Uses a minimal list (limit=1) as the probe.
  capability: async (projectId: string): Promise<boolean> => {
    try {
      await request<SourceListResponse>(
        `/api/v1/projects/${projectId}/sources?limit=1&offset=0`,
      );
      return true;
    } catch {
      return false;
    }
  },

  list: (projectId: string, limit = 50, offset = 0) =>
    request<SourceListResponse>(
      `/api/v1/projects/${projectId}/sources?limit=${limit}&offset=${offset}`,
    ),

  get: (projectId: string, sourceId: string) =>
    request<SourceDetailResponse>(
      `/api/v1/projects/${projectId}/sources/${sourceId}`,
    ),

  upload: (projectId: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return request<Source>(`/api/v1/projects/${projectId}/sources`, {
      method: 'POST',
      body: fd,
    });
  },

  // uploadURL ingests a website. The server fetches the URL synchronously,
  // extracts the main text (Readability-style), optionally follows the
  // sitemap, and creates a Source of type "url". Errors surface fast — bad
  // URL, robots.txt block, no extractable text — instead of being deferred
  // to the worker.
  uploadURL: (projectId: string, body: { url: string; name?: string; follow_sitemap?: boolean }) =>
    request<Source>(`/api/v1/projects/${projectId}/sources/url`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // createNote creates an inline note source. The server queues it through
  // the same async sources-worker pipeline as documents but skips the parser
  // stage. Returns 202 and the new Source in pending status.
  createNote: (projectId: string, body: CreateNoteRequest) =>
    request<Source>(`/api/v1/projects/${projectId}/sources`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // updateNote updates a note's metadata or body. A body change resets the
  // source to pending and the worker re-embeds; metadata-only edits keep
  // the existing status. PATCH on a "failed" note resets it to pending —
  // the documented retry path.
  updateNote: (projectId: string, sourceId: string, body: UpdateNoteRequest) =>
    request<Source>(`/api/v1/projects/${projectId}/sources/${sourceId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  delete: (projectId: string, sourceId: string) =>
    request<{ status: string }>(
      `/api/v1/projects/${projectId}/sources/${sourceId}`,
      { method: 'DELETE' },
    ),

  // createExternal records a picked selection as a group source and returns 202.
  // Enumeration, download and ingestion happen asynchronously in the worker, so
  // this returns immediately even for a large folder.
  createExternal: (projectId: string, body: CreateExternalRequest) =>
    request<Source>(`/api/v1/projects/${projectId}/sources/external`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // sync re-reconciles a group source against current Drive state: new files are
  // added, changed files re-ingested, removed files deleted. Returns 202, or 409
  // when a prior sync has not settled.
  sync: (projectId: string, sourceId: string) =>
    request<Source>(`/api/v1/projects/${projectId}/sources/${sourceId}/sync`, {
      method: 'POST',
    }),

  blobURL: (projectId: string, sourceId: string) =>
    `${API_BASE}/api/v1/projects/${projectId}/sources/${sourceId}/blob`,
};

// PDF and PPTX are parsed as knowledge-base text (pure-Go PDF text layer; PPTX
// slides via OOXML). Scanned / custom-CMap PDFs with no extractable text layer
// surface a clear "no extractable text" failure rather than crashing.
export const SUPPORTED_TYPES = ['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'md', 'txt'] as const;
export const SUPPORTED_TYPES_DISPLAY = SUPPORTED_TYPES.join(', ').toUpperCase();

// SUPPORTED_DASHBOARD_TYPES extends SUPPORTED_TYPES with "url" — URLs are
// not a multipart-uploadable file type but they do appear in the source
// list, the type-icon lookup, and the dashboard's "supported types" copy.
export const SUPPORTED_DASHBOARD_TYPES_DISPLAY = `${SUPPORTED_TYPES_DISPLAY}, URL`;

// formatBytes renders a byte count as "123 KB" / "1.2 MB" etc.
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
