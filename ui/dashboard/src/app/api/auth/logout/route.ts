import { NextResponse } from 'next/server';
import { decode } from 'next-auth/jwt';
import { getDiscovery } from '@/lib/oidc-refresh';
import { cookies } from 'next/headers';
import { VIEW_MODE_COOKIE } from '@/lib/business/view-mode';
import { BUSINESS_PROJECT_COOKIE } from '@/lib/business/project-store';

type CookieStore = Awaited<ReturnType<typeof cookies>>;

// Logout route — clears the local session AND ends the IdP session (RP-initiated
// / federated logout). Clearing only the local cookie is not enough: the IdP
// keeps its own SSO session cookie and silently re-authenticates the user on the
// next sign-in, so the logout button appears to do nothing (advanced RBAC #321).
//
// The IdP end-session endpoint is resolved in this order:
//   1. AUTH_LOGOUT_URL — explicit operator override (any IdP), e.g.
//        Auth0:    https://your-tenant.auth0.com/v2/logout
//   2. the `end_session_endpoint` discovered from AUTH_ISSUER_URL — so standard
//      OIDC providers (Keycloak, Okta, Entra ID, …) work with no extra config.
// If neither resolves we fall back to a local-only logout (redirect to /login).
//
// id_token_hint is included when it can be recovered: some IdPs (Okta) REQUIRE
// it to terminate the SSO session, and others (Keycloak) use it to skip the
// logout-confirmation prompt. It is read by decoding the session cookie
// server-side (no session refresh, and the id_token is never surfaced on the
// client Session), and is best-effort — logout still proceeds without it.
async function idpLogoutEndpoint(): Promise<string | undefined> {
  if (process.env.AUTH_LOGOUT_URL) {
    return process.env.AUTH_LOGOUT_URL;
  }
  const issuer = process.env.AUTH_ISSUER_URL;
  if (!issuer) {
    return undefined;
  }
  try {
    return (await getDiscovery(issuer)).end_session_endpoint;
  } catch {
    return undefined;
  }
}

// idTokenHint decodes the Auth.js session cookie (reassembling chunked cookies)
// to recover the stored id_token, WITHOUT running the jwt callback (so no token
// refresh on the logout path). Auth.js derives the JWT encryption key from the
// secret + a salt equal to the cookie name, so decode uses the same salt.
// Returns undefined on any miss/failure — the caller then logs out without a hint.
async function idTokenHint(cookieStore: CookieStore): Promise<string | undefined> {
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!secret) {
    return undefined;
  }
  const all = cookieStore.getAll();
  // Prefer the __Secure- cookie (https) then the plain one (http).
  for (const base of ['__Secure-authjs.session-token', 'authjs.session-token']) {
    const whole = all.find((c) => c.name === base)?.value;
    const chunks = all
      .filter((c) => c.name.startsWith(`${base}.`))
      .sort((a, b) => Number(a.name.slice(base.length + 1)) - Number(b.name.slice(base.length + 1)))
      .map((c) => c.value);
    const raw = whole ?? (chunks.length ? chunks.join('') : undefined);
    if (!raw) {
      continue;
    }
    try {
      const jwt = await decode({ token: raw, secret, salt: base });
      if (jwt && typeof jwt.idToken === 'string') {
        return jwt.idToken;
      }
    } catch {
      // Wrong salt / rotated secret / malformed — try the next candidate.
    }
  }
  return undefined;
}

export async function GET() {
  const baseUrl = process.env.NEXTAUTH_URL || process.env.AUTH_URL || 'http://localhost:3000';
  const returnTo = `${baseUrl}/login`;

  const cookieStore = await cookies();

  // Recover the id_token_hint BEFORE clearing the session cookies.
  const hint = await idTokenHint(cookieStore);

  // Clear the local NextAuth session cookies.
  cookieStore.getAll().forEach((cookie) => {
    if (cookie.name.startsWith('authjs.') || cookie.name.startsWith('__Secure-authjs.')) {
      cookieStore.delete(cookie.name);
    }
  });

  // And the business view's preference (#519). It belongs to the person who
  // turned it on, not to the browser: without this the next person to sign in
  // on the same profile would land in a view they never opted into. The
  // active-project cookie goes with it — it names a project the next reader
  // may not be able to open.
  //
  // Clearing it also puts the next reader back to "never asked", so the
  // chooser (`components/business/ViewChooser.tsx`) asks them rather than
  // handing them somebody else's answer. That is the intent, not a side
  // effect.
  cookieStore.delete(VIEW_MODE_COOKIE);
  cookieStore.delete(BUSINESS_PROJECT_COOKIE);

  const endpoint = await idpLogoutEndpoint();
  if (endpoint) {
    const url = new URL(endpoint);
    // OIDC RP-Initiated Logout (Keycloak, Okta, Entra ID, …).
    url.searchParams.set('post_logout_redirect_uri', returnTo);
    if (process.env.AUTH_CLIENT_ID) {
      url.searchParams.set('client_id', process.env.AUTH_CLIENT_ID);
    }
    if (hint) {
      url.searchParams.set('id_token_hint', hint);
    }
    // Auth0 uses 'returnTo' instead of 'post_logout_redirect_uri'; harmless to
    // OIDC-standard providers that ignore unknown params.
    url.searchParams.set('returnTo', returnTo);
    return NextResponse.redirect(url.toString());
  }

  // No IdP logout endpoint resolved — local-only logout.
  return NextResponse.redirect(returnTo);
}
