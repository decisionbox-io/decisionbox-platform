// The deployment's OAuth app registration, and the two questions a data-source
// screen asks about signing in.
//
// There is no consent round trip here. A data source that signs in does not hold
// a grant: it names a connection that does, which is an ordinary data-source
// mutation. The code itself is obtained in the browser (lib/google-signin) and
// posted to the connection routes.
//
// The registration is not a data-source endpoint either — one registered client
// serves every consumer of that OAuth provider, external-storage connectors
// included — so it lives outside either feature's route group.
//
// Nothing here names a provider. Which sources sign in is read off the registry
// metadata the API already serves, so a second provider adopting it needs no
// client change.

import type { AuthMethod, ProviderMeta } from '@/lib/api';

/** The registry's name for three-legged OAuth. Mirrors the Go constant. */
export const FLOW_AUTHORIZATION_CODE = 'authorization_code';

/** The config key naming the connection a data source reads through. Mirrors
 *  the Go constant: the server composes the secret slot from it, so this
 *  carries a connection id and never a key. */
export const CREDENTIAL_REF = 'credential_ref';

/** The deployment's registered OAuth client for one provider. The client
 *  secret is write-only and reported by presence alone, exactly like a
 *  warehouse credential. */
export interface OAuthAppRegistration {
  provider: string;
  configured: boolean;
  client_id: string;
  redirect_uri: string;
  has_client_secret: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  if (!res.ok) {
    let body: { error?: string } = {};
    try { body = await res.json(); } catch { /* fall through */ }
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  const data = await res.json();
  return data.data as T;
}

export const datasourceOAuthApi = {
  /** Reads the deployment's app registration for a provider (admin only). */
  getApp: (provider: string) =>
    request<OAuthAppRegistration>(`/api/v1/integrations/oauth-apps/${encodeURIComponent(provider)}`),
  /** Stores the app registration. An omitted or empty field keeps what is
   *  stored, so the secret need not be re-entered to correct the client id. */
  saveApp: (provider: string, fields: Record<string, string>) =>
    request<OAuthAppRegistration>(
      `/api/v1/integrations/oauth-apps/${encodeURIComponent(provider)}`,
      { method: 'PUT', body: JSON.stringify(fields) },
    ),
};

/** authorizationCodeMethod returns a provider's three-legged auth method, or
 *  undefined when it has none. Read from the declared flow rather than from an
 *  empty field list: a method with no fields is what this looks like, but
 *  "declares no fields" is a symptom and the flow is the fact. */
export function authorizationCodeMethod(provider: ProviderMeta | undefined): AuthMethod | undefined {
  return (provider?.auth_methods ?? []).find(
    (m) => m.flow === FLOW_AUTHORIZATION_CODE && Boolean(m.authorization),
  );
}

/** signsInWith reports whether this data source is configured to authenticate
 *  by signing in with its provider.
 *
 *  The stored method must match explicitly. A source saved while its provider
 *  offered one method stored no choice, and the day a three-legged method is
 *  added an empty value does not become consent to use it — the server refuses
 *  such an authorization, so offering the button would be a dead end. */
export function signsInWith(
  provider: ProviderMeta | undefined,
  savedAuthMethod: string | undefined,
): AuthMethod | undefined {
  const method = authorizationCodeMethod(provider);
  return method && savedAuthMethod === method.id ? method : undefined;
}
