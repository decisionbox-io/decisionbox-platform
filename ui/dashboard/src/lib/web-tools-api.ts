// Enterprise API client for web tools.
//
//   GET /api/v1/projects/{id}/web-tools            the project's settings, and the deployment's
//   PUT /api/v1/projects/{id}/web-tools            replace the project's settings
//   GET /api/v1/projects/{id}/web-tools/activity   what left the deployment, newest first

export interface WebToolsSettings {
  enabled: boolean;
  only_sites: string[];
  blocked_sites: string[];
  blocked_terms: string[];
  updated_at?: string;
  updated_by?: string;
}

export interface WebToolsDeployment {
  provider: string;
  fetch_mode: string;
  only_sites: string[];
  blocked_sites: string[];
  max_searches_per_turn: number;
  max_fetches_per_turn: number;
  max_searches_per_run: number;
  max_fetches_per_run: number;
}

export interface WebToolsView {
  settings: WebToolsSettings;
  deployment: WebToolsDeployment;
}

export interface WebActivity {
  id: string;
  project_id: string;
  surface?: string;
  session_id?: string;
  turn_id?: string;
  run_id?: string;
  kind: 'search' | 'fetch';
  status: 'sent' | 'refused' | 'failed';
  text: string;
  objective?: string;
  rule?: string;
  detail?: string;
  provider?: string;
  reader?: string;
  fallback?: boolean;
  provenance?: string;
  results?: { url: string; title?: string }[];
  chars?: number;
  latency_ms: number;
  created_at: string;
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body && typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(path, { ...options, headers: { ...headers, ...(options?.headers as Record<string, string>) } });
  } catch (err) {
    throw new Error(`Cannot connect to DecisionBox API. Original error: ${(err as Error).message}`);
  }
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json.error || `API error: ${res.status}`);
  }
  return (json.data ?? json) as T;
}

export const webToolsApi = {
  get: (projectId: string) => request<WebToolsView>(`/api/v1/projects/${projectId}/web-tools`),

  // Replaces the settings whole: every list is sent, an empty one clears it.
  save: (projectId: string, s: Pick<WebToolsSettings, 'enabled' | 'only_sites' | 'blocked_sites' | 'blocked_terms'>) =>
    request<WebToolsView>(`/api/v1/projects/${projectId}/web-tools`, {
      method: 'PUT',
      body: JSON.stringify({
        enabled: s.enabled,
        only_sites: s.only_sites,
        blocked_sites: s.blocked_sites,
        blocked_terms: s.blocked_terms,
      }),
    }),

  activity: (projectId: string, before?: string) => {
    const q = new URLSearchParams({ limit: '50' });
    if (before) q.set('before', before);
    return request<{ entries: WebActivity[] }>(`/api/v1/projects/${projectId}/web-tools/activity?${q}`);
  },
};

/** parseList turns a textarea (one entry per line, or comma-separated) into a list. */
export function parseList(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
