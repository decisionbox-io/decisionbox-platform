// Enterprise API client for the Support Bundle / diagnostics endpoints
// served by decisionbox-enterprise/supportbundle/handler. Mirrors the
// fetch/error pattern of the other ui/src/lib/*-api.ts clients.

const API_BASE = '';

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body) {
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
      `Original error: ${(err as Error).message}`
    );
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    const e = new Error(`support-bundle api: non-JSON response (status ${res.status})`) as Error & { status?: number };
    e.status = res.status;
    throw e;
  }
  if (!res.ok) {
    const err = (json as { error?: string }).error ?? `API error: ${res.status}`;
    const e = new Error(err) as Error & { status?: number };
    e.status = res.status;
    throw e;
  }
  return json as T;
}

// --- Types (mirror supportbundle/api + bundle.Manifest) ---

export type Scope = 'global' | 'project' | 'run';

export interface CollectorMeta {
  name: string;
  status: 'ok' | 'unavailable' | 'error';
  note?: string;
  duration_ms: number;
}

export interface Manifest {
  schema_version: number;
  generated_at: string;
  scope: { kind: Scope; project_id?: string; run_id?: string };
  generator: { version: string; commit: string; build_date: string };
  collectors: CollectorMeta[];
  redaction: { total: number; counts?: Record<string, number> };
}

export interface GenerateResponse {
  bundle_id: string;
  generated_at: string;
  expires_at: string;
  filename: string;
  scope: { kind: Scope; project_id?: string; run_id?: string };
  verdict: string; // summary.md
  manifest: Manifest;
  redaction_report: string; // redaction-report.txt
}

export interface GenerateRequest {
  scope: Scope;
  project_id?: string;
  run_id?: string;
}

export const diagnosticsApi = {
  generate(req: GenerateRequest): Promise<GenerateResponse> {
    return request<GenerateResponse>('/api/v1/support-bundle/generate', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  },
  downloadUrl(bundleId: string): string {
    return `/api/v1/support-bundle/${encodeURIComponent(bundleId)}/download`;
  },
  async download(bundleId: string): Promise<Blob> {
    const res = await fetch(this.downloadUrl(bundleId));
    if (!res.ok) {
      throw new Error(`Download failed (status ${res.status})`);
    }
    return res.blob();
  },
};

export function statusColor(status: CollectorMeta['status']): string {
  switch (status) {
    case 'ok':
      return 'green';
    case 'unavailable':
      return 'yellow';
    default:
      return 'red';
  }
}
