// Enterprise API client for the executive-summary feature.
//
//   GET  /api/v1/discoveries/{id}/exec-summary[?version=N]
//   GET  /api/v1/discoveries/{id}/exec-summary/versions
//   POST /api/v1/discoveries/{id}/exec-summary/regenerate
//   GET  /api/v1/projects/{id}/exec-summaries[?limit=N]
//
// Wire types mirror libs/go-common/models/exec_summary.go. Keep field
// names in sync — the Go struct uses snake_case in its JSON tags, so
// every field here is the same string the server emits.

const API_BASE = '';

// ----- structured document -----

export interface ExecutiveSummary {
  id: string;
  project_id: string;
  discovery_id: string;
  version: number;
  language: string;
  model: string;
  prompt_version?: string;
  generated_at: string;
  generated_by: string;
  tokens_used?: number;
  duration_ms?: number;
  status: 'generating' | 'ready' | 'failed';
  error?: string;
  issue: IssueMeta;
  lead: LeadSection;
  sections?: ThemedSection[];
  action: ActionSection;
  about: AboutSection;
  cited_insight_ids?: string[];
  cited_rec_ids?: string[];
}

export interface IssueMeta {
  title: string;
  issue_label: string;
  date_label: string;
  scan_count: number;
  insight_count: number;
  recommendation_count: number;
}

export interface LeadSection {
  kicker?: string;
  headline: string;
  headline_accent?: string;
  deck?: string;
  article?: Paragraph[];
  pull_quote?: string;
  sidebar: Sidebar;
  stat_row?: Stat[];
  stories?: Story[];
}

export interface ThemedSection {
  slug: string;
  nav_title: string;
  analysis_area?: string;
  kicker?: string;
  headline: string;
  deck?: string;
  article?: Paragraph[];
  pull_quote?: string;
  sidebar: Sidebar;
  stat_row?: Stat[];
  sub_stories?: SubStory[];
}

export interface ActionSection {
  headline: string;
  deck?: string;
  timeframes?: ActionTimeframe[];
}

export interface ActionTimeframe {
  label: string;
  subtitle?: string;
  items?: ActionItem[];
}

export interface ActionItem {
  title: string;
  body?: string;
  citations?: Citation[];
}

export interface AboutSection {
  headline?: string;
  deck?: string;
  body?: Paragraph[];
  pull_quote?: string;
}

export interface Paragraph {
  text: string;
  lede?: boolean;
}

export interface Sidebar {
  critical_card?: Card | null;
  brand_card?: Card | null;
}

export interface Card {
  eyebrow?: string;
  items?: CardItem[];
  big_stats?: BigStat[];
}

export interface CardItem {
  bold: string;
  sub?: string;
  citations?: Citation[];
}

export interface BigStat {
  value: string;
  sub?: string;
  citations?: Citation[];
}

export interface Stat {
  value: string;
  label: string;
  severity?: 'critical' | 'warn' | 'ok' | '';
  citations?: Citation[];
}

export interface Story {
  kicker?: string;
  headline: string;
  deck?: string;
  body?: Paragraph[];
  ref_slug?: string;
  ref_label?: string;
  citations?: Citation[];
}

export interface SubStory {
  kicker?: string;
  headline: string;
  body?: Paragraph[];
  bar_list?: BarItem[];
  citations?: Citation[];
}

export interface BarItem {
  label: string;
  value: string;
  severity?: 'critical' | 'warn' | 'ok' | '';
  bar_percent: number;
  citations?: Citation[];
}

export interface Citation {
  type: 'insight' | 'recommendation';
  id: string;
}

// ----- list / regenerate types -----

export interface VersionInfo {
  id: string;
  discovery_id: string;
  version: number;
  status: 'generating' | 'ready' | 'failed';
  error?: string;
  language: string;
  model: string;
  generated_at: string;
  generated_by: string;
}

export interface RegenerateRequest {
  language?: string;
}

export interface RegenerateResponse {
  version: number;
  status: 'generating';
}

// ----- HTTP wrapper -----

// FetchResult bundles the response body together with the HTTP
// status code so callers can distinguish "compiling" (202) from
// "ready" (200) without a second probe.
export interface FetchResult<T> {
  data: T;
  status: number;
}

async function fetchJSON<T>(path: string, options?: RequestInit): Promise<FetchResult<T>> {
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
  if (res.status === 204) {
    return { data: undefined as T, status: 204 };
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json.error || `API error: ${res.status}`);
  }
  return { data: (json.data ?? json) as T, status: res.status };
}

export const execSummaryApi = {
  // get returns the latest version (or a specific version when
  // `version` is provided). Status 202 means a placeholder is being
  // compiled; the caller polls until status flips to 200.
  get: (discoveryId: string, version?: number): Promise<FetchResult<ExecutiveSummary>> => {
    const qs = version && version > 0 ? `?version=${version}` : '';
    return fetchJSON<ExecutiveSummary>(`/api/v1/discoveries/${discoveryId}/exec-summary${qs}`);
  },

  // versions lists every version a discovery has, newest first.
  versions: async (discoveryId: string): Promise<VersionInfo[]> => {
    const r = await fetchJSON<{ versions: VersionInfo[] }>(`/api/v1/discoveries/${discoveryId}/exec-summary/versions`);
    return r.data?.versions ?? [];
  },

  // regenerate triggers a fresh version. Admin-only. Returns the new
  // version number immediately — the body is generated asynchronously.
  regenerate: async (discoveryId: string, body?: RegenerateRequest): Promise<RegenerateResponse> => {
    const r = await fetchJSON<RegenerateResponse>(`/api/v1/discoveries/${discoveryId}/exec-summary/regenerate`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    });
    return r.data;
  },

  // listByProject returns the most-recent N summaries across a
  // project. Used by the project-wide "Reading list" page.
  listByProject: async (projectId: string, limit = 50): Promise<VersionInfo[]> => {
    const r = await fetchJSON<{ summaries: VersionInfo[] }>(`/api/v1/projects/${projectId}/exec-summaries?limit=${limit}`);
    return r.data?.summaries ?? [];
  },
};
