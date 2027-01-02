// Enterprise API client for Slack integration.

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

export interface SlackConfig {
  configured: boolean;
  dashboard_url: string;
  default_channel: string;
  has_bot_token: boolean;
  has_signing_secret: boolean;
  updated_at: string;
}

export interface ProjectChannel {
  project_id: string;
  project_name: string;
  channel_id: string;
  enabled: boolean;
  notify_severity: string;
  notify_on_failure: boolean;
  updated_at: string;
}

export interface ChannelMeta {
  type: string;
  name: string;
  description: string;
  fields: { key: string; label: string; description: string; required: boolean; type: string; scope: string; default?: string; placeholder?: string }[];
}

// --- API ---

export const slackApi = {
  // Channel types (generic)
  listChannelTypes: () =>
    request<ChannelMeta[]>('/api/v1/integrations/channels'),

  // Instance config
  getConfig: () =>
    request<SlackConfig>('/api/v1/integrations/slack/config'),

  saveConfig: (data: { bot_token?: string; signing_secret?: string; dashboard_url?: string; default_channel?: string }) =>
    request<{ configured: boolean }>('/api/v1/integrations/slack/config', {
      method: 'PUT', body: JSON.stringify(data),
    }),

  // Test notification
  testNotification: (channelId: string) =>
    request<{ status: string }>('/api/v1/integrations/slack/test', {
      method: 'POST', body: JSON.stringify({ channel_id: channelId }),
    }),

  // Project channels
  listChannels: () =>
    request<ProjectChannel[]>('/api/v1/integrations/slack/channels'),

  saveChannel: (channel: Partial<ProjectChannel> & { project_id: string; channel_id: string }) =>
    request<ProjectChannel>('/api/v1/integrations/slack/channels', {
      method: 'PUT', body: JSON.stringify(channel),
    }),

  deleteChannel: (projectId: string) =>
    request<void>(`/api/v1/integrations/slack/channels?project_id=${projectId}`, {
      method: 'DELETE',
    }),
};
