// Enterprise API client for Reports in Ask.
//
//   GET    /api/v1/projects/{id}/reports[?session_id=&limit=]
//   GET    /api/v1/projects/{id}/reports/{rid}
//   GET    /api/v1/projects/{id}/reports/{rid}/download[/{version}]
//   POST   /api/v1/projects/{id}/reports/{rid}/regenerate
//   DELETE /api/v1/projects/{id}/reports/{rid}
//   POST   /api/v1/projects/{id}/ask/sessions/{sid}/style-reference
//
// Wire types mirror the Go structs in enterprise reports/models.go. Every
// field here is the snake_case name the server emits — keep them in sync.

export type ReportFormat = 'pdf' | 'xlsx' | 'docx' | 'pptx';

export const REPORT_FORMATS: ReportFormat[] = ['pdf', 'xlsx', 'docx', 'pptx'];

export const FORMAT_LABELS: Record<ReportFormat, string> = {
  pdf: 'PDF',
  xlsx: 'Excel',
  docx: 'Word',
  pptx: 'PowerPoint',
};

export interface RenderMetrics {
  pages: number;
  slides: number;
  sheets: number;
  charts_embedded: number;
  tables_embedded: number;
}

export interface Violation {
  type: string;
  block_id?: string;
  element?: string;
  detail?: string;
}

export interface ReportVersion {
  version: number;
  source: string;
  format: ReportFormat;
  size_bytes: number;
  metrics: RenderMetrics;
  violations?: Violation[];
  created_at: string;
}

export interface Report {
  id: string;
  project_id: string;
  session_id: string;
  title: string;
  format: ReportFormat;
  source: string;
  data_as_of: string;
  refine_passes: number;
  created_by: string;
  versions: ReportVersion[];
  created_at: string;
  updated_at: string;
  style?: StyleProfile;
}

export interface StyleProfile {
  primary_colour: string;
  accent_colour: string;
  background_colour: string;
  text_colour: string;
  heading_font: string[];
  body_font: string[];
  locale: string;
  table_style: string;
  origin: string;
  substitutions?: string[];
  structure_offer?: string[];
}

export interface StyleReferenceResult {
  style_profile: StyleProfile;
  substitutions?: string[];
  structure_offer?: string[];
  approximated: boolean;
}

export interface RegenerateResult {
  report_id: string;
  version: number;
  format: ReportFormat;
  metrics: RenderMetrics;
  violations?: Violation[];
  data_as_of: string;
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, options);
  } catch (err) {
    throw new Error(`Cannot connect to DecisionBox API. Original error: ${(err as Error).message}`);
  }
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json.error || `API error: ${res.status}`);
  }
  // Unwrap the platform's {"data": …} envelope by PRESENCE, not by truthiness:
  // a legitimate null or empty body inside the envelope must come back as
  // itself, not as the envelope object.
  return (json && typeof json === 'object' && 'data' in json ? json.data : json) as T;
}

// downloadURL is a plain link rather than a fetch: the browser handles the
// Content-Disposition, so the file is saved with the name the server chose and
// no blob has to be held in memory.
export function downloadURL(projectId: string, reportId: string, version?: number): string {
  const suffix = version && version > 0 ? `/${version}` : '';
  return `/api/v1/projects/${projectId}/reports/${reportId}/download${suffix}`;
}

// The Ask tools that can produce a document. Their tool events are how the
// chat learns a report came out of a turn — see enterprise reports/agentplugin.
const REPORT_TOOLS = new Set(['generate_report', 'edit_report']);

// ReportArtifact is one document a turn produced, ready to offer for download.
export interface ReportArtifact {
  reportId: string;
  version: number;
  title: string;
  format: ReportFormat;
  href: string;
}

// reportArtifactsOf picks the documents a turn actually PRODUCED out of its
// tool events, so the chat can hand them over directly rather than only saying
// where they went.
//
// A report tool call that produced nothing — listing what a report could be
// built from, reading a source back before editing it — carries no
// download_path, and is skipped here.
//
// The server's path is accepted only when it is exactly the one this client
// would build for that report and version. A tool event is stored data that
// travels through the database, and a download button has to point at the
// report it names and nowhere else; a mismatch means no button, never a button
// somewhere unexpected.
export function reportArtifactsOf(
  events: { name: string; output?: unknown; error?: string }[] | undefined,
  projectId: string,
): ReportArtifact[] {
  // Keyed by report so a turn that generated a document and then corrected its
  // layout offers the corrected one, not both.
  const latest = new Map<string, ReportArtifact>();
  for (const ev of events ?? []) {
    if (!REPORT_TOOLS.has(ev.name) || ev.error) continue;
    const out = ev.output;
    if (!out || typeof out !== 'object' || Array.isArray(out)) continue;
    const o = out as Record<string, unknown>;
    const reportId = typeof o.report_id === 'string' ? o.report_id : '';
    const version = typeof o.version === 'number' ? o.version : 0;
    const format = o.format as ReportFormat;
    if (!reportId || version < 1 || !REPORT_FORMATS.includes(format)) continue;
    const href = downloadURL(projectId, reportId, version);
    if (o.download_path !== href) continue;
    const title = typeof o.title === 'string' && o.title.trim() ? o.title.trim() : 'Report';
    const seen = latest.get(reportId);
    if (!seen || version > seen.version) {
      latest.set(reportId, { reportId, version, title, format, href });
    }
  }
  return [...latest.values()];
}

export interface ReportsPage {
  reports: Report[];
  total: number;
  offset: number;
}

export const reportsApi = {
  // list returns one page plus the project's total, so the library can say
  // whether there is more to fetch rather than showing the most recent N as if
  // it were everything.
  list: async (
    projectId: string,
    opts?: { sessionId?: string; limit?: number; offset?: number },
  ): Promise<ReportsPage> => {
    const params = new URLSearchParams();
    if (opts?.sessionId) params.set('session_id', opts.sessionId);
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.offset) params.set('offset', String(opts.offset));
    const qs = params.toString() ? `?${params.toString()}` : '';
    const page = await request<ReportsPage>(`/api/v1/projects/${projectId}/reports${qs}`);
    return { reports: page?.reports ?? [], total: page?.total ?? 0, offset: page?.offset ?? 0 };
  },

  get: (projectId: string, reportId: string): Promise<Report> =>
    request<Report>(`/api/v1/projects/${projectId}/reports/${reportId}`),

  // regenerate re-renders the stored source — after a style reference has been
  // uploaded, or into a different format. It does NOT re-run any query: the
  // figures stay frozen at data_as_of.
  regenerate: (projectId: string, reportId: string, format?: ReportFormat): Promise<RegenerateResult> =>
    request<RegenerateResult>(`/api/v1/projects/${projectId}/reports/${reportId}/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(format ? { format } : {}),
    }),

  remove: (projectId: string, reportId: string): Promise<void> =>
    request<void>(`/api/v1/projects/${projectId}/reports/${reportId}`, { method: 'DELETE' }),

  // uploadStyleReference teaches this conversation the look of a document the
  // customer already uses. The file is read once and discarded; only the
  // resolved profile is kept, on the session.
  uploadStyleReference: (projectId: string, sessionId: string, file: File): Promise<StyleReferenceResult> => {
    const body = new FormData();
    body.append('file', file);
    return request<StyleReferenceResult>(
      `/api/v1/projects/${projectId}/ask/sessions/${sessionId}/style-reference`,
      { method: 'POST', body },
    );
  },
};

// formatBytes renders a file size for the versions table.
export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// describeMetrics renders whichever measurement the format actually has: a
// spreadsheet has sheets, a deck has slides, a document has pages.
export function describeMetrics(version: ReportVersion): string {
  const m = version.metrics;
  const parts: string[] = [];
  if (m.pages > 0) parts.push(`${m.pages} page${m.pages === 1 ? '' : 's'}`);
  if (m.slides > 0) parts.push(`${m.slides} slide${m.slides === 1 ? '' : 's'}`);
  if (m.sheets > 0) parts.push(`${m.sheets} sheet${m.sheets === 1 ? '' : 's'}`);
  if (m.tables_embedded > 0) parts.push(`${m.tables_embedded} table${m.tables_embedded === 1 ? '' : 's'}`);
  if (m.charts_embedded > 0) parts.push(`${m.charts_embedded} chart${m.charts_embedded === 1 ? '' : 's'}`);
  return parts.join(' · ') || '—';
}

/**
 * Fetches a document and hands it to the browser as a file.
 *
 * A plain link to the download route navigates AWAY from the app, and
 * when the server refuses — the document was deleted, or it belongs to
 * whoever made it, which is how `reports.ErrNotFound` reads to everyone
 * else — the reader lands on a blank page showing
 * `{"error":"report not found"}`. Can hit exactly that. So the request
 * is made from here, the bytes are saved only if they arrive, and a
 * refusal comes back as a message the screen can show.
 *
 * Throws with the server's own words where it sent any.
 */
export async function downloadReport(href: string, filename: string): Promise<void> {
  const response = await fetch(href);
  if (!response.ok) {
    const said = await response
      .json()
      .then((body: unknown) => (body as { error?: string })?.error)
      .catch(() => undefined);
    throw new Error(
      said
      || (response.status === 404
        ? 'That document is no longer available.'
        : `The document could not be downloaded (${response.status}).`),
    );
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    // Freed on the next tick: revoking while the click is still being
    // handled cancels the save in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/** What to call the saved file: the document's title and its format. */
export function reportFilename(title: string, format: string, version: number): string {
  const stem = title.trim().replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80) || 'report';
  return `${stem} v${version}.${format}`;
}
