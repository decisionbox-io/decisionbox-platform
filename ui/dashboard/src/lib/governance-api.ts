// Enterprise API client for governance and audit features.
// Uses the same fetch/proxy pattern as the community api.ts.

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
      headers: { ...headers, ...options?.headers as Record<string, string> },
    });
  } catch (err) {
    throw new Error(
      `Cannot connect to DecisionBox API. ` +
      `Make sure the API is running. ` +
      `Original error: ${(err as Error).message}`
    );
  }

  // Handle 204 No Content (e.g., DELETE responses)
  if (res.status === 204) {
    return undefined as T;
  }

  const json = await res.json();

  if (!res.ok) {
    throw new Error(json.error || `API error: ${res.status}`);
  }

  return json.data as T;
}

// --- Governance Types ---

export interface GovernancePolicy {
  id: string;
  project_id: string;
  name: string;
  rules: GovernanceRule[];
  mode: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface GovernanceRule {
  id: string;
  type: string;
  dataset?: string;
  table?: string;
  column?: string;
  pattern?: string;
  reason?: string;
}

export interface DataClassification {
  id: string;
  project_id: string;
  dataset: string;
  table: string;
  column: string;
  level: string;
  created_at: string;
}

export interface GovernanceAuditEntry {
  id: string;
  timestamp: string;
  project_id: string;
  action: string;
  dataset?: string;
  table?: string;
  column?: string;
  rule_id?: string;
  details?: string;
}

// --- Audit Types ---

export interface AuditEvent {
  id: string;
  timestamp: string;
  user_email: string;
  org_id: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  user_agent: string;
  ip_address: string;
}

export interface AuditListResponse {
  events: AuditEvent[];
  total: number;
  limit: number;
  skip: number;
}

export interface AuditFilter {
  user?: string;
  method?: string;
  path?: string;
  start?: string;
  end?: string;
  limit?: number;
  skip?: number;
}

// --- Constants ---

export const RULE_TYPES = [
  { value: 'exclude_dataset', label: 'Exclude Dataset' },
  { value: 'exclude_table', label: 'Exclude Table' },
  { value: 'exclude_table_pattern', label: 'Exclude Table (Pattern)' },
  { value: 'exclude_column', label: 'Exclude Column' },
  { value: 'exclude_column_pattern', label: 'Exclude Column (Pattern)' },
];

export const CLASSIFICATION_LEVELS = [
  { value: 'safe', label: 'Safe', color: 'green' },
  { value: 'internal', label: 'Internal', color: 'blue' },
  { value: 'confidential', label: 'Confidential', color: 'yellow' },
  { value: 'pii', label: 'PII', color: 'red' },
  { value: 'restricted', label: 'Restricted', color: 'grape' },
];

// --- Governance API ---

export const governanceApi = {
  // Policies
  listPolicies: (projectId: string) =>
    request<GovernancePolicy[]>(`/api/v1/governance/policies?project_id=${projectId}`),

  createPolicy: (policy: Partial<GovernancePolicy>) =>
    request<GovernancePolicy>('/api/v1/governance/policies', {
      method: 'POST', body: JSON.stringify(policy),
    }),

  getPolicy: (id: string) =>
    request<GovernancePolicy>(`/api/v1/governance/policies/${id}`),

  updatePolicy: (id: string, policy: Partial<GovernancePolicy>) =>
    request<GovernancePolicy>(`/api/v1/governance/policies/${id}`, {
      method: 'PUT', body: JSON.stringify(policy),
    }),

  deletePolicy: (id: string) =>
    request<void>(`/api/v1/governance/policies/${id}`, { method: 'DELETE' }),

  // Classifications
  listClassifications: (projectId: string) =>
    request<DataClassification[]>(`/api/v1/governance/classifications?project_id=${projectId}`),

  setClassification: (c: Partial<DataClassification>) =>
    request<DataClassification>('/api/v1/governance/classifications', {
      method: 'POST', body: JSON.stringify(c),
    }),

  deleteClassification: (id: string) =>
    request<void>(`/api/v1/governance/classifications/${id}`, { method: 'DELETE' }),

  // Governance audit log
  listGovernanceAuditLog: (projectId: string, limit = 100, skip = 0) =>
    request<{ entries: GovernanceAuditEntry[]; total: number }>(`/api/v1/governance/audit-log?project_id=${projectId}&limit=${limit}&skip=${skip}`),

  // API audit log
  listAuditLogs: (filter: AuditFilter = {}) => {
    const params = new URLSearchParams();
    if (filter.user) params.set('user', filter.user);
    if (filter.method) params.set('method', filter.method);
    if (filter.path) params.set('path', filter.path);
    if (filter.start) params.set('start', filter.start);
    if (filter.end) params.set('end', filter.end);
    if (filter.limit) params.set('limit', String(filter.limit));
    if (filter.skip) params.set('skip', String(filter.skip));
    return request<AuditListResponse>(`/api/v1/audit-logs?${params.toString()}`);
  },
};
