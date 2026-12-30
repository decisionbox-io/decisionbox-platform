import NextAuth, { type Account } from 'next-auth';
import type { JWT } from 'next-auth/jwt';
import { extractRolesFromToken } from '@/lib/rbac';
import { REFRESH_SKEW_SECONDS, jwtExp, refreshAccessToken } from '@/lib/oidc-refresh';

const rolesClaimName = process.env.AUTH_CLAIM_ROLES || 'roles';

// Which token to send to the API for authentication:
//   "access_token" (default) — JWT access token with custom API audience.
//     Works with: Auth0, Okta, Entra ID, Keycloak, AWS Cognito.
//     Requires AUTH_AUDIENCE to be set.
//   "id_token" — JWT id_token with client_id as audience.
//     Works with: Google (opaque access tokens), any OIDC provider.
//     Set AUTH_AUDIENCE to the client_id on the API side.
const tokenType = process.env.AUTH_TOKEN_TYPE || 'access_token';

// Scopes requested at the authorization endpoint. Defaults to the OIDC
// baseline that every supported provider accepts. Keycloak issues a
// session-tied refresh token at this scope set so the refresh path here
// works out of the box. Auth0 / Okta / Microsoft Entra ID gate refresh
// tokens on the optional `offline_access` scope — operators on those
// providers must set `AUTH_SCOPE="openid profile email offline_access"`.
// Google rejects `offline_access` outright; its refresh flow uses the
// `access_type=offline` authorization parameter instead and is intended
// for service workflows, so the dashboard does not enable it automatically.
// `AUTH_SCOPE` is taken verbatim — it must include `openid`.
const scope = process.env.AUTH_SCOPE || 'openid profile email';

function pickApiToken(account: Account): string | undefined {
  return tokenType === 'id_token' ? account.id_token : account.access_token;
}

function pickRefreshedApiToken(refreshed: {
  access_token?: string;
  id_token?: string;
}): string | undefined {
  return tokenType === 'id_token' ? refreshed.id_token : refreshed.access_token;
}

function deriveExp(
  apiToken: string | undefined,
  fallback: number | undefined,
): number | undefined {
  return jwtExp(apiToken) ?? fallback;
}

// Auth.js configuration for OIDC authentication.
// Supports any OIDC-compliant IdP (Auth0, Okta, Entra ID, Google, Keycloak, etc.)
// via environment variables — no code changes needed per provider.
//
// IdP logout is handled separately via /api/auth/logout route,
// configured with AUTH_LOGOUT_URL env var (e.g., https://tenant.auth0.com/v2/logout).
export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    {
      id: 'oidc',
      name: 'SSO',
      type: 'oidc',
      issuer: process.env.AUTH_ISSUER_URL,
      clientId: process.env.AUTH_CLIENT_ID,
      clientSecret: process.env.AUTH_CLIENT_SECRET,
      authorization: {
        params: {
          scope,
          ...(tokenType === 'access_token' && process.env.AUTH_AUDIENCE
            ? { audience: process.env.AUTH_AUDIENCE }
            : {}),
        },
      },
    },
  ],
  callbacks: {
    async jwt({ token, account }) {
      // Initial sign-in: capture everything we need to refresh later.
      if (account) {
        const apiToken = pickApiToken(account);
        token.apiToken = apiToken;
        // Kept in the JWT (NOT surfaced on the client Session) so the logout
        // route can pass it as id_token_hint for RP-initiated logout — required
        // by some IdPs (e.g. Okta) to terminate the SSO session (advanced RBAC
        // #321). Read server-side by decoding the session cookie, never via the
        // session callback, so it isn't exposed to browser code.
        token.idToken = account.id_token;
        token.refreshToken = account.refresh_token;
        token.apiTokenExp = deriveExp(
          apiToken,
          typeof account.expires_at === 'number' ? account.expires_at : undefined,
        );
        token.roles = apiToken
          ? extractRolesFromToken(apiToken, rolesClaimName)
          : [];
        delete token.error;
        return token;
      }

      // Subsequent invocations: refresh proactively if we are within the
      // skew window of expiry.
      const now = Math.floor(Date.now() / 1000);
      let exp = typeof token.apiTokenExp === 'number' ? token.apiTokenExp : 0;
      if (exp === 0 && token.apiToken) {
        // Legacy session minted by a build that did not persist
        // apiTokenExp. Recover from the JWT payload itself so users who
        // were already signed in before this version shipped ride out
        // the remaining lifetime of their captured token instead of
        // being kicked back to /login on the first request after the
        // upgrade.
        const recovered = jwtExp(token.apiToken);
        if (recovered !== undefined) {
          exp = recovered;
          token.apiTokenExp = recovered;
        }
      }
      if (exp > now + REFRESH_SKEW_SECONDS) {
        return token;
      }

      if (!token.refreshToken) {
        // No refresh credential — fail closed so the middleware can force
        // a fresh sign-in instead of proxying calls with a dead token.
        token.error = 'RefreshAccessTokenError';
        return token;
      }

      try {
        const refreshed = await refreshAccessToken(token.refreshToken);
        const apiToken = pickRefreshedApiToken(refreshed);
        if (!apiToken) {
          // The IdP may omit id_token from the refresh response even when
          // it issued one originally. In id_token mode we have no usable
          // bearer for the API, so treat this as a refresh failure rather
          // than silently downgrading to access_token (different audience,
          // different claim set, would break API validation).
          throw new Error(
            `refresh response did not include a ${tokenType}`,
          );
        }
        token.apiToken = apiToken;
        // Refresh-token rotation: keep the new one when present, fall back
        // to the previous one otherwise.
        if (refreshed.refresh_token) {
          token.refreshToken = refreshed.refresh_token;
        }
        // Refresh the id_token_hint when the IdP returns a new id_token; keep the
        // prior one otherwise.
        if (refreshed.id_token) {
          token.idToken = refreshed.id_token;
        }
        token.apiTokenExp = deriveExp(
          apiToken,
          typeof refreshed.expires_in === 'number'
            ? Math.floor(Date.now() / 1000) + refreshed.expires_in
            : undefined,
        );
        token.roles = extractRolesFromToken(apiToken, rolesClaimName);
        delete token.error;
        return token;
      } catch (err) {
        console.warn(
          '[auth] OIDC refresh-token grant failed; user must re-authenticate',
          err instanceof Error ? err.message : err,
        );
        token.error = 'RefreshAccessTokenError';
        return token;
      }
    },
    async session({ session, token }) {
      const t = token as JWT;
      session.apiToken = t.apiToken;
      session.roles = t.roles ?? [];
      if (t.error) {
        session.error = t.error;
      }
      return session;
    },
  },
  pages: {
    signIn: '/login',
  },
});
