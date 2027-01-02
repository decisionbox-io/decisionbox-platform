// Enterprise API client for external-storage connectors (Google Drive in v1).
//
// Two surfaces:
//   - instance-admin app registration: /api/v1/integrations/connectors/{kind}/config
//   - project-scoped connections:      /api/v1/projects/{id}/connections
//
// Mirrors the request/response shape of email-api.ts so the pattern stays
// consistent across enterprise integrations.

import type { PickedItem } from './sources-api';

const API_BASE = '';

// GDRIVE_KIND is the only connector kind shipped today. The API surface is
// kind-parameterised so a second provider needs no client changes.
export const GDRIVE_KIND = 'gdrive';

export type ConnectionStatus = 'connected' | 'degraded' | 'revoked';

export interface Connection {
  id: string;
  project_id: string;
  /** The OAuth provider the grant was issued by, e.g. 'google'. */
  provider: string;
  /** What the grant was obtained for — a connector kind, or a data-source
   *  provider. A grant is not fungible between them: consent covered one
   *  consumer's scopes. */
  consumer: string;
  display_name: string;
  external_account?: string;
  status: ConnectionStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
}

// PickerToken is a short-lived, least-privilege access token for one native
// picker session. It is NOT the connection's grant: the refresh token never
// leaves the API, and the broad token the worker uses never reaches the browser.
export interface PickerToken {
  access_token: string;
  expires_at?: string;
  scope?: string;
}

export interface CreateConnectionResponse {
  connection: Connection;
  picker_token?: PickerToken;
}

// ConnectorConfigField mirrors the connector's own field declaration, so the
// instance-admin form renders from the backend rather than a hardcoded list.
export interface ConnectorConfigField {
  key: string;
  label: string;
  description: string;
  required: boolean;
  type: string; // 'string' | 'credential'
  placeholder: string;
  browser_safe: boolean;
}

// ConnectorConfig carries only browser-safe values. client_secret is
// backend-only and is reported by presence alone.
//
// Readiness is two answers. `registration_complete` is a fact about the shared
// OAuth app and the same for every consumer of it; `configured` is a fact about
// THIS connector, which needs its own fields on top.
export interface ConnectorConfig {
  kind: string;
  configured: boolean;
  registration_complete: boolean;
  /** The OAuth provider whose registration this connector authenticates with. */
  oauth_provider?: string;
  config: Record<string, string>;
  has_client_secret: boolean;
  config_fields: ConnectorConfigField[];
}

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

export const connectorsApi = {
  // available reports whether the connectors plugin is serving this deployment.
  //
  // Connectors are off by default: the routes 404 unless the operator sets
  // CONNECTORS_ENABLED *and* the license carries the connectors_enabled
  // entitlement. Without this probe the dashboard would offer a Google Drive
  // flow that fails on its first request. The connection list is the cheapest
  // connector route and the only one a member may call, so it answers the
  // question; the body is never read, because an unmounted route replies with
  // the router's plain-text 404 rather than the API's JSON envelope.
  //
  // Only a 404 means "absent". Any other failure leaves the feature visible and
  // lets the real error surface where the user can see it.
  available: async (projectId: string): Promise<boolean> => {
    try {
      const res = await fetch(`${API_BASE}/api/v1/projects/${projectId}/connections`);
      return res.status !== 404;
    } catch {
      return false;
    }
  },

  // --- instance-admin app registration ---

  getConfig: (kind: string = GDRIVE_KIND) =>
    request<ConnectorConfig>(`/api/v1/integrations/connectors/${kind}/config`),

  // saveConfig stores the app registration. Omit or blank a field to leave the
  // stored value untouched — a saved client_secret is never sent back down, so
  // an untouched password input submits an empty string.
  saveConfig: (kind: string, config: Record<string, string>) =>
    request<{ configured: boolean }>(
      `/api/v1/integrations/connectors/${kind}/config`,
      { method: 'PUT', body: JSON.stringify(config) },
    ),

  // --- project-scoped connections ---

  listConnections: (projectId: string) =>
    request<{ connections: Connection[] }>(
      `/api/v1/projects/${projectId}/connections`,
    ),

  // createConnection exchanges an OAuth authorization code for a durable grant
  // and returns the connection plus a picker token for the session that follows.
  // The redirect URI the exchange presents is backend-owned instance config, not
  // sent from here — the browser cannot steer the exchange.
  createConnection: (
    projectId: string,
    body: { consumer: string; code: string; display_name?: string },
  ) =>
    request<CreateConnectionResponse>(
      `/api/v1/projects/${projectId}/connections`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  // pickerToken mints a fresh token for a later picker session on an existing
  // connection, so re-picking never re-prompts for consent.
  pickerToken: (projectId: string, connectionId: string) =>
    request<PickerToken>(
      `/api/v1/projects/${projectId}/connections/${connectionId}/token`,
      { method: 'POST' },
    ),

  // deleteConnection revokes the grant at the provider and cascade-deletes the
  // connection's sources and everything ingested from them.
  deleteConnection: (projectId: string, connectionId: string) =>
    request<{ status: string }>(
      `/api/v1/projects/${projectId}/connections/${connectionId}`,
      { method: 'DELETE' },
    ),
};

// summarizeSelections renders a group source's picked set for the sources list,
// e.g. "2 folders, 1 file".
export function summarizeSelections(selections?: PickedItem[]): string {
  if (!selections || selections.length === 0) return 'No selections';
  const folders = selections.filter((s) => s.is_folder).length;
  const files = selections.length - folders;
  const parts: string[] = [];
  if (folders > 0) parts.push(`${folders} folder${folders === 1 ? '' : 's'}`);
  if (files > 0) parts.push(`${files} file${files === 1 ? '' : 's'}`);
  return parts.join(', ');
}
