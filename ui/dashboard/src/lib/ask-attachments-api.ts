// Enterprise API client for file attachments in Ask.
//
//   GET    /api/v1/projects/{id}/ask/attachments/config
//   POST   /api/v1/projects/{id}/ask/attachments                 multipart: session_id (optional), file
//   GET    /api/v1/projects/{id}/ask/sessions/{sid}/attachments
//   DELETE /api/v1/projects/{id}/ask/sessions/{sid}/attachments/{aid}
//   GET    /api/v1/projects/{id}/ask/sessions/{sid}/attachments/{aid}/download
//
// Wire types mirror enterprise askfiles (Attachment) and askfiles/httpapi.
// Attachments belong to one conversation: they are never knowledge sources.

import type { ToolEvent } from '@/lib/ask-api';

export interface AskAttachment {
  id: string;
  project_id: string;
  session_id: string;
  name: string;
  kind: string;
  content_type: string;
  image?: boolean;
  size: number;
  sha256: string;
  created_at: string;
  /** Index of the question the file was sent with; absent while it waits in the composer. */
  message?: number;
}

export interface AttachmentsConfig {
  /** The deployment runs attachments and this person may use them. */
  enabled: boolean;
  max_files: number;
  max_file_bytes: number;
  max_session_bytes: number;
  accept_extensions: string[];
}

export interface UploadResult {
  /** The conversation the file belongs to — new when the upload started one. */
  session_id: string;
  attachment: AskAttachment;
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
  return (json && typeof json === 'object' && 'data' in json ? json.data : json) as T;
}

export const askAttachmentsApi = {
  config: (projectId: string): Promise<AttachmentsConfig> =>
    request<AttachmentsConfig>(`/api/v1/projects/${projectId}/ask/attachments/config`),

  list: async (projectId: string, sessionId: string): Promise<AskAttachment[]> => {
    const res = await request<{ attachments: AskAttachment[] }>(
      `/api/v1/projects/${projectId}/ask/sessions/${sessionId}/attachments`,
    );
    return res?.attachments ?? [];
  },

  // upload attaches one file. Without a sessionId the server starts a new
  // conversation for it and returns its id. session_id goes before the file:
  // the server streams the file straight into storage.
  upload: (projectId: string, sessionId: string | null, file: File): Promise<UploadResult> => {
    const body = new FormData();
    if (sessionId) body.append('session_id', sessionId);
    body.append('file', file);
    return request<UploadResult>(`/api/v1/projects/${projectId}/ask/attachments`, { method: 'POST', body });
  },

  remove: (projectId: string, sessionId: string, attachmentId: string): Promise<void> =>
    request<void>(`/api/v1/projects/${projectId}/ask/sessions/${sessionId}/attachments/${attachmentId}`, {
      method: 'DELETE',
    }),
};

// attachmentDownloadURL is where a conversation's file is downloaded from.
// Fetched (downloadReport) rather than followed, so a refusal is shown in
// place instead of as JSON on a blank page.
export function attachmentDownloadURL(projectId: string, sessionId: string, attachmentId: string): string {
  return `/api/v1/projects/${projectId}/ask/sessions/${sessionId}/attachments/${attachmentId}/download`;
}

// isSent says the file has gone with a question.
export function isSent(a: AskAttachment): boolean {
  return typeof a.message === 'number';
}

// formatSize renders a file size for a chip.
export function formatSize(bytes: number): string {
  if (!bytes || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// checkBeforeUpload says why a file cannot be attached, before it is sent:
// the server checks the same rules, this only saves the round trip.
export function checkBeforeUpload(
  file: File,
  cfg: AttachmentsConfig,
  current: AskAttachment[],
): string | null {
  const dot = file.name.lastIndexOf('.');
  const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
  if (!cfg.accept_extensions.includes(ext)) {
    return `${file.name} can't be attached. Attach ${cfg.accept_extensions.join(', ')} files.`;
  }
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > cfg.max_file_bytes) {
    return `${file.name} is larger than the ${Math.round(cfg.max_file_bytes / (1024 * 1024))} MB limit for one file.`;
  }
  if (current.length >= cfg.max_files) {
    return `A conversation can hold ${cfg.max_files} files. Remove one to attach another.`;
  }
  const used = current.reduce((n, a) => n + a.size, 0);
  if (used + file.size > cfg.max_session_bytes) {
    return `The files in a conversation can add up to ${Math.round(cfg.max_session_bytes / (1024 * 1024))} MB.`;
  }
  return null;
}

// filesUsed says, from a turn's tool events, which of the conversation's
// files the model read (run_python, matched by the file's name in the code it
// ran) and which pictures it looked at (view_image). A run that names no file
// (an overview of all of them) is reported as `readAny`. Failed calls read
// nothing and count for nothing.
export function filesUsed(
  events: ToolEvent[] | undefined,
  names: string[],
): { read: string[]; looked: string[]; readAny: boolean; lookedAny: boolean } {
  const read = new Set<string>();
  const looked = new Set<string>();
  let readAny = false;
  let lookedAny = false;
  for (const ev of events ?? []) {
    if (ev.error) continue;
    if (ev.name === 'run_python') {
      const code = typeof ev.args?.code === 'string' ? ev.args.code : '';
      const hits = names.filter((n) => code.includes(n));
      hits.forEach((n) => read.add(n));
      if (hits.length === 0) readAny = true;
    } else if (ev.name === 'view_image') {
      const path = typeof ev.args?.path === 'string' ? ev.args.path : '';
      const base = path.split('/').pop() ?? '';
      if (names.includes(base)) looked.add(base);
      else lookedAny = true;
    }
  }
  return { read: [...read], looked: [...looked], readAny: readAny && read.size === 0, lookedAny: lookedAny && looked.size === 0 };
}

// filesUsedLine is that as one line for a reader: "Read pricing-policy.docx",
// "Read budget.xlsx and terms.pdf · Looked at chart.png", or "" when the
// turn used no file.
export function filesUsedLine(events: ToolEvent[] | undefined, names: string[]): string {
  const u = filesUsed(events, names);
  const list = (xs: string[]) => (xs.length <= 2 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
  const parts: string[] = [];
  if (u.read.length > 0) parts.push(`Read ${list(u.read)}`);
  else if (u.readAny) parts.push('Read the attached files');
  if (u.looked.length > 0) parts.push(`Looked at ${list(u.looked)}`);
  else if (u.lookedAny) parts.push(u.read.length > 0 || u.readAny ? 'Looked at a page' : 'Looked at an attached file');
  return parts.join(' · ');
}
