import { NextRequest, NextResponse } from 'next/server';
import {
  Agent,
  fetch as undiciFetch,
  type BodyInit as UndiciBodyInit,
  type HeadersInit as UndiciHeadersInit,
} from 'undici';
import { auth } from '@/lib/auth';
import { hasMinRole, shouldBlockByRole, extractRolesFromToken } from '@/lib/rbac';
import type { Session } from 'next-auth';
import { isBusinessMode } from '@/lib/business/view-mode';
import {
  BUSINESS_PROJECT_COOKIE,
  BUSINESS_PROJECT_MAX_AGE_SECONDS,
} from '@/lib/business/project-store';
import { businessDestination, isBusinessPath } from '@/lib/business/routes';

const authEnabled = process.env.AUTH_ENABLED === 'true';

// Node's global fetch is undici, which defaults headersTimeout and
// bodyTimeout to 5 minutes. That cap kills long synchronous endpoints
// (pack-generation synth on Opus + a 270k-char prompt routinely runs
// 5–8 minutes). The dispatcher below raises both caps to 20 minutes —
// a safety belt while the synchronous endpoints are still in use; an
// async-job migration of pack-gen will eliminate the need for this
// entirely. Browser-side fetch has no comparable timeout, so raising
// the proxy is sufficient end-to-end. Mirrors the community
// dashboard's middleware.ts; keep both in sync.
const proxyTimeoutMs = 20 * 60_000;
const longRunningProxy = new Agent({
  headersTimeout: proxyTimeoutMs,
  bodyTimeout: proxyTimeoutMs,
});

// Force Node.js runtime so the undici Agent is usable. Edge runtime
// uses a different fetch implementation that doesn't honour the
// dispatcher option.
export const runtime = 'nodejs';

// Route-level role requirements. `pageGated` marks routes whose PAGE performs
// its own /me-based role gate (honouring loading) — for those the edge
// middleware may defer an unresolved custom role (advanced RBAC #321) and let
// the page make the fine-grained call. Routes without a downstream gate must
// stay strict here, or a custom role the middleware can't resolve would reach a
// page with no client-side enforcement at all.
const routeRoles: { pattern: string; role: string; pageGated: boolean }[] = [
  { pattern: '/projects/*/governance', role: 'admin', pageGated: true },
  { pattern: '/projects/*/audit', role: 'admin', pageGated: true },
  { pattern: '/projects/*/integrations', role: 'admin', pageGated: false },
  // /settings/usage is not listed either: it is the usage.view permission,
  // which an admin can grant to any role; the page gates on it via /me.
  // /projects/new is not listed: creating a project is the project.create
  // permission, which any role — a built-in viewer included — may be granted,
  // and the edge cannot resolve permissions. The page gates on it via /me.
  // The business view's Settings pages (24 Dec 2026) are for admins only;
  // SettingsFrame gates them too, which is what holds on cloud.
  { pattern: '/b/settings/projects', role: 'admin', pageGated: true },
  { pattern: '/b/settings/roles', role: 'admin', pageGated: true },
  { pattern: '/b/settings/usage', role: 'admin', pageGated: true },
  { pattern: '/b/settings/license', role: 'admin', pageGated: true },
  { pattern: '/b/settings/diagnostics', role: 'admin', pageGated: true },
];

function matchRoute(pathname: string, pattern: string): boolean {
  const pathParts = pathname.split('/').filter(Boolean);
  const patternParts = pattern.split('/').filter(Boolean);

  if (pathParts.length < patternParts.length) return false;

  for (let i = 0; i < patternParts.length; i++) {
    if (patternParts[i] === '*') continue;
    if (patternParts[i] !== pathParts[i]) return false;
  }
  return true;
}

function isAlwaysPassThrough(pathname: string): boolean {
  // Auth.js routes, login page, and the K8s/ALB-facing health endpoint
  // must never go through auth gating.
  return (
    pathname.startsWith('/api/auth/') ||
    pathname === '/login' ||
    pathname === '/health'
  );
}

// The business view (#519) is a second, read-only UI under /b. With it on, a
// full-dashboard page route leads back into it: a mirrored route lands on the
// screen that answers the same question, anything else on the page that
// explains it needs the full view and offers one click back. Never a 404 and
// never a dead end.
//
// Done here so the right shell is the FIRST paint, with no full dashboard
// rendered and thrown away. It is not the only gate: the cloud-enterprise
// tenant overlays this file wholesale with its own copy, so the enterprise
// AppShell carries the same decision (through the same businessDestination) for
// the deployments this middleware never runs on. See
// components/layout/AppShell.tsx.
//
// [notAdmin]: only admins may use the full view (21 Dec 2026), so for anyone
// the session shows is below admin this is the business view whatever the
// cookie says. A custom role is not decided here (shouldBlockByRole defers
// it); the shell's /me-based gate decides it.
function businessModeRedirect(request: NextRequest, notAdmin = false): NextResponse | null {
  const { pathname, search } = request.nextUrl;
  // /api/* is the business view's own data; the switch endpoint is how a
  // reader leaves. Neither may be redirected.
  if (pathname.startsWith('/api/') || pathname === '/view-mode') return null;
  if (isBusinessPath(pathname)) return null;
  if (!notAdmin && !isBusinessMode(request.cookies)) return null;

  const destination = businessDestination(pathname, search);
  // The project goes in the ADDRESS as well as the cookie. A full page load
  // reads the cookie on the server and the shell opens the right project —
  // but a client-side navigation into this redirect never re-runs that
  // layout, so the provider kept the project it already had and the
  // destination rendered the wrong one's findings. In the address, the
  // view adopts it either way.
  const url = destination.projectId && !destination.url.includes('p=')
    ? destination.url + (destination.url.includes('?') ? '&' : '?') + `p=${encodeURIComponent(destination.projectId)}`
    : destination.url;
  const response = NextResponse.redirect(new URL(url, request.url));
  if (destination.projectId) {
    // The path named a project, so it becomes the active one — otherwise a
    // colleague's link to project B would render project A's findings.
    response.cookies.set({
      name: BUSINESS_PROJECT_COOKIE,
      value: destination.projectId,
      maxAge: BUSINESS_PROJECT_MAX_AGE_SECONDS,
      path: '/',
      sameSite: 'lax',
      secure: request.nextUrl.protocol === 'https:',
    });
  }
  return response;
}

// A run's video file. Served through Next's rewrite proxy, not a response
// built here: Next drops Content-Length from a response the middleware builds,
// and Safari is fussy about ranged video that arrives without it.
const VIDEO_FILE = /^\/api\/v1\/discoveries\/[^/]+\/video\/file$/;

async function proxyApiRequest(
  request: NextRequest,
  authHeader: string | null,
): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;
  const apiUrl = process.env.API_URL || 'http://localhost:8080';
  const targetUrl = `${apiUrl}${pathname}${search}`;

  if (request.method === 'GET' && VIDEO_FILE.test(pathname)) {
    // The rewrite proxy passes the API's own headers through unchanged
    // (Content-Length, Content-Range, Accept-Ranges), and the request header
    // override carries the session's bearer token upstream.
    const upstream = new Headers(request.headers);
    upstream.delete('host');
    if (authHeader) upstream.set('Authorization', authHeader);
    return NextResponse.rewrite(new URL(targetUrl), { request: { headers: upstream } });
  }

  const headers = new Headers(request.headers);
  // Remove host header (will be set by fetch to the target)
  headers.delete('host');
  if (authHeader) {
    headers.set('Authorization', authHeader);
  }

  // Use undici directly with the long-timeout dispatcher so
  // headersTimeout / bodyTimeout accommodate multi-minute LLM calls.
  // The casts narrow undici's HeadersInit / BodyInit type mismatches
  // versus the global lib.dom equivalents; the runtime objects are
  // unchanged so multi-value request headers (Cookie repeats) and
  // streamed bodies (POST/PUT/PATCH) round-trip verbatim.
  const response = await undiciFetch(targetUrl, {
    method: request.method,
    headers: headers as unknown as UndiciHeadersInit,
    body: (request.body ?? undefined) as unknown as UndiciBodyInit | undefined,
    duplex: 'half',
    dispatcher: longRunningProxy,
  });

  // Forward the response back to the client. Construct the Headers
  // from the undici response directly so repeated headers (Set-Cookie
  // is the canonical case) preserve every value.
  const responseHeaders = new Headers(
    response.headers as unknown as HeadersInit,
  );
  // Remove transfer-encoding to avoid issues with Next.js
  responseHeaders.delete('transfer-encoding');

  return new NextResponse(response.body as unknown as ReadableStream | null, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
}

// NoAuth middleware — used when AUTH_ENABLED is not "true". Does NOT
// invoke Auth.js, so deployments without NEXTAUTH_SECRET continue to
// boot cleanly. Only forwards /api/* to the backend.
async function noAuthMiddleware(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;
  if (isAlwaysPassThrough(pathname)) return NextResponse.next();
  const business = businessModeRedirect(request);
  if (business) return business;
  if (!pathname.startsWith('/api/')) return NextResponse.next();
  return proxyApiRequest(request, null);
}

// Authed middleware — wrapped with Auth.js's `auth()` HOF so refreshed
// JWTs produced by the jwt() callback (see lib/auth.ts) are serialised
// back into the response Set-Cookie header. A bare `await auth()` inside
// a custom middleware reads the session but does NOT persist updates,
// which would cause refresh-token-rotation IdPs to invalidate every
// other request after the first refresh.
const authedMiddlewareInner = auth(async (request) => {
  const session = request.auth as Session | null;
  const { pathname } = request.nextUrl;

  // Non-API page routes
  if (!pathname.startsWith('/api/')) {
    if (!session || session.error) {
      // No session, or the JWT callback failed to refresh the IdP access
      // token (refresh token expired/revoked/IdP unreachable). The user
      // must re-authenticate; the ?reason query param lets the login page
      // surface a banner instead of looking like a redirect loop.
      const loginUrl = new URL('/login', request.url);
      if (session?.error) {
        loginUrl.searchParams.set('reason', 'session_expired');
      }
      return NextResponse.redirect(loginUrl);
    }

    const rolesClaimName = process.env.AUTH_CLAIM_ROLES || 'roles';
    const roles = session.roles || (session.apiToken ? extractRolesFromToken(session.apiToken, rolesClaimName) : []);

    // Before the role gate: in business mode a full-view route never renders,
    // so the role it would have required is moot.
    const business = businessModeRedirect(request, shouldBlockByRole(roles, 'admin'));
    if (business) return business;

    for (const route of routeRoles) {
      if (matchRoute(pathname, route.pattern)) {
        // On a page-gated route, defer an unresolved custom role to the page's
        // own /me-based gate (a custom role may resolve to a sufficient tier
        // server-side — advanced RBAC #321). On a route with no downstream gate,
        // stay strict so an unresolved role isn't let through to an ungated page.
        const blocked = route.pageGated
          ? shouldBlockByRole(roles, route.role)
          : !hasMinRole(roles, route.role);
        if (blocked) {
          return NextResponse.redirect(new URL('/', request.url));
        }
        break;
      }
    }
    return NextResponse.next();
  }

  // /api/* — proxy to the backend with the Bearer token injected
  if (!session) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (session.error) {
    return NextResponse.json({ error: 'session_expired' }, { status: 401 });
  }
  const authHeader = session.apiToken ? `Bearer ${session.apiToken}` : null;
  return proxyApiRequest(request, authHeader);
});

// Pass-through routes (login page, Auth.js handlers, health probe) must
// bypass Auth.js so the JWT callback doesn't fire — otherwise a
// near-expired session cookie hitting /login or /health would trigger a
// refresh attempt that:
//   - delays the pass-through response by up to AUTH_REFRESH_TIMEOUT_MS
//     during an IdP outage, and
//   - can append Set-Cookie headers to /api/auth/* responses that the
//     real Auth.js route handler is about to set itself.
function authedMiddleware(request: NextRequest, ctx: unknown): Promise<Response> | Response {
  if (isAlwaysPassThrough(request.nextUrl.pathname)) {
    return NextResponse.next();
  }
  return (authedMiddlewareInner as (
    req: NextRequest,
    ctx: unknown,
  ) => Promise<Response> | Response)(request, ctx);
}

// Runtime API proxy + auth enforcement + route-level RBAC.
export default authEnabled ? authedMiddleware : noAuthMiddleware;

export const config = {
  // Run on API routes, login, and all app pages. Skip:
  //   - _next/static, _next/image  → Next.js internals
  //   - Paths ending in common static asset extensions → files served from
  //     public/ (logo, icons, fonts). Without this, unauthenticated requests
  //     for /logo-icon.png, /favicon.svg, /fonts/*.woff2, etc. are redirected
  //     to /login and the assets never load.
  matcher: [
    '/((?!_next/static|_next/image|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff|woff2|ttf|eot)$).*)',
  ],
};
