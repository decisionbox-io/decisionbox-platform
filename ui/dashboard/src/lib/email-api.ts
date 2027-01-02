// Enterprise API client for the email integration.

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body) {
    headers['Content-Type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(path, {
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

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json.error || `API error: ${res.status}`);
  }
  return json.data as T;
}

// --- Types ---

export interface EmailConfigField {
  key: string;
  label: string;
  description: string;
  required: boolean;
  type: string; // text | number | boolean | select | credential
  default?: string;
  placeholder?: string;
  options?: string[];
}

export interface EmailAuthMethod {
  id: string;
  name: string;
  description: string;
  fields?: EmailConfigField[];
}

export interface EmailProviderMeta {
  id: string;
  name: string;
  description: string;
  config_fields: EmailConfigField[];
  auth_methods?: EmailAuthMethod[];
}

export interface EmailConfig {
  /** DecisionBox sends this workspace's email (cloud): no provider, sender or credentials to show. */
  managed?: boolean;
  provider: string;
  config: Record<string, string>;
  from_address: string;
  dashboard_url: string;
  configured: boolean;
  has_credentials: Record<string, boolean>;
}

export interface EmailCategory {
  id: string;
  label: string;
  description: string;
  supports_severity: boolean;
}

export interface CategoryConfig {
  enabled: boolean;
  recipients: string[];
  min_severity?: string;
}

export interface EmailRecipients {
  project_id: string;
  project_name?: string;
  categories: Record<string, CategoryConfig>;
}

export interface SaveEmailConfigRequest {
  provider: string;
  config: Record<string, string>;
  from_address: string;
  dashboard_url: string;
}

// --- API ---

export const emailApi = {
  listProviders: () => request<EmailProviderMeta[]>('/api/v1/integrations/email/providers'),

  listCategories: () => request<EmailCategory[]>('/api/v1/integrations/email/categories'),

  getConfig: () => request<EmailConfig>('/api/v1/integrations/email/config'),

  saveConfig: (data: SaveEmailConfigRequest) =>
    request<{ configured: boolean; validation_error: string }>('/api/v1/integrations/email/config', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  test: (to: string) =>
    request<{ status: string }>('/api/v1/integrations/email/test', {
      method: 'POST',
      body: JSON.stringify({ to }),
    }),

  listRecipients: () => request<EmailRecipients[]>('/api/v1/integrations/email/recipients'),

  saveRecipients: (r: EmailRecipients) =>
    request<EmailRecipients>('/api/v1/integrations/email/recipients', {
      method: 'PUT',
      body: JSON.stringify(r),
    }),

  deleteRecipients: (projectId: string) =>
    request<void>(`/api/v1/integrations/email/recipients?project_id=${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
    }),
};
