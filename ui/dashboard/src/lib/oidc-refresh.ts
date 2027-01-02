// OIDC refresh-token grant for the dashboard's Auth.js JWT callback.
//
// The dashboard's NextAuth session cookie outlives the IdP access token by a
// wide margin (cookie defaults to 30 days; Keycloak / Auth0 / Okta access
// tokens typically expire in 5–60 minutes). Without an explicit refresh path
// the JWT callback only captures the token once at sign-in, then keeps
// proxying the same expired bearer until the user re-authenticates. This
// module performs the refresh grant against the issuer's token endpoint
// (discovered from /.well-known/openid-configuration) and serialises
// concurrent refresh attempts so refresh-token rotation cannot race itself.

import { decodeJwtPayload } from '@/lib/rbac';

// Refresh proactively when this many seconds remain on the access token.
export const REFRESH_SKEW_SECONDS = 60;

const DISCOVERY_TIMEOUT_MS = 10_000;
const REFRESH_TIMEOUT_MS = 10_000;

export interface OIDCDiscovery {
  token_endpoint: string;
  // RP-initiated logout endpoint (advanced RBAC #321): used to end the IdP
  // session on logout. Optional — not every provider advertises it.
  end_session_endpoint?: string;
}

export interface RefreshedTokens {
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
}

// Discovery is cached per issuer for the process lifetime once it succeeds.
// A failed discovery clears the cached promise so the next caller retries
// (otherwise a transient IdP outage at boot would wedge the dashboard).
const discoveryCache = new Map<string, Promise<OIDCDiscovery>>();

export function _resetDiscoveryCacheForTests(): void {
  discoveryCache.clear();
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function getDiscovery(issuerUrl: string): Promise<OIDCDiscovery> {
  const normalised = issuerUrl.replace(/\/+$/, '');
  let cached = discoveryCache.get(normalised);
  if (cached) return cached;

  const promise = (async () => {
    const url = `${normalised}/.well-known/openid-configuration`;
    const res = await fetchWithTimeout(
      url,
      { method: 'GET', headers: { Accept: 'application/json' } },
      DISCOVERY_TIMEOUT_MS,
    );
    if (!res.ok) {
      throw new Error(`OIDC discovery failed: ${res.status} ${res.statusText}`);
    }
    const json = (await res.json()) as Partial<OIDCDiscovery>;
    if (!json.token_endpoint) {
      throw new Error('OIDC discovery document missing token_endpoint');
    }
    return {
      token_endpoint: json.token_endpoint,
      end_session_endpoint: json.end_session_endpoint,
    };
  })().catch((err) => {
    discoveryCache.delete(normalised);
    throw err;
  });

  discoveryCache.set(normalised, promise);
  cached = promise;
  return cached;
}

// In-flight refresh dedupe keyed by refresh_token so concurrent JWT
// callbacks observing the same expired session share a single network
// round-trip. Entries are deleted on settle (success or failure) so the
// next caller hits the network again.
//
// Known limitation (issue #61): for IdPs with strict refresh-token
// rotation enabled (off by default for Keycloak / Auth0 / Okta), a
// request that left the browser before the rotated Set-Cookie landed
// can arrive after the in-flight entry is gone and POST the invalidated
// old token, surfacing as session_expired. Fix is a brief post-resolution
// grace cache; deferred until a deployment hits it.
const inFlightRefreshes = new Map<string, Promise<RefreshedTokens>>();

export function _clearInFlightRefreshesForTests(): void {
  inFlightRefreshes.clear();
}

export async function refreshAccessToken(
  refreshToken: string,
): Promise<RefreshedTokens> {
  const existing = inFlightRefreshes.get(refreshToken);
  if (existing) return existing;

  const issuer = process.env.AUTH_ISSUER_URL;
  const clientId = process.env.AUTH_CLIENT_ID;
  const clientSecret = process.env.AUTH_CLIENT_SECRET;
  if (!issuer) throw new Error('AUTH_ISSUER_URL is not configured');
  if (!clientId) throw new Error('AUTH_CLIENT_ID is not configured');

  const promise = (async () => {
    const disc = await getDiscovery(issuer);
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };
    if (clientSecret) {
      // Confidential client → HTTP Basic. This is the OAuth 2.0 default
      // (client_secret_basic) and is accepted by every major OIDC provider
      // we support; client_secret_post is opt-in and not universally
      // enabled.
      const credentials = Buffer.from(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
      ).toString('base64');
      headers.Authorization = `Basic ${credentials}`;
    } else {
      // Public client (PKCE) — client_id goes in the body.
      body.set('client_id', clientId);
    }
    const res = await fetchWithTimeout(
      disc.token_endpoint,
      { method: 'POST', headers, body },
      REFRESH_TIMEOUT_MS,
    );
    const json = (await res.json().catch(() => ({}))) as RefreshedTokens & {
      error?: string;
      error_description?: string;
    };
    if (!res.ok) {
      const detail = json?.error_description || json?.error || res.statusText;
      throw new Error(`refresh_token grant failed: ${res.status} ${detail}`);
    }
    return json;
  })().finally(() => {
    inFlightRefreshes.delete(refreshToken);
  });

  inFlightRefreshes.set(refreshToken, promise);
  return promise;
}

// Returns the `exp` claim (seconds since epoch) embedded in the JWT, or
// undefined if the token is missing/opaque/malformed. Callers should fall
// back to account.expires_at when this returns undefined.
export function jwtExp(token: string | undefined | null): number | undefined {
  if (!token) return undefined;
  const claims = decodeJwtPayload(token);
  return typeof claims.exp === 'number' ? claims.exp : undefined;
}
