import { NextRequest, NextResponse } from 'next/server';
import {
  Agent,
  fetch as undiciFetch,
  type BodyInit as UndiciBodyInit,
  type HeadersInit as UndiciHeadersInit,
} from 'undici';
import { proxyErrorResponse } from '@/lib/proxyError';

// Runtime API proxy — reads API_URL env var at request time (not build
// time). Proxies all /api/* requests to the backend API server-side
// so the browser never talks to the API directly.
//
// Configuration via env var:
//   API_URL=http://decisionbox-api:8080  (K8s cluster-internal)
//   API_URL=http://localhost:8080         (local dev, default)
//
// Long-running requests:
//
// Node's global fetch is undici, which defaults headersTimeout and
// bodyTimeout to 5 minutes. That cap kills long synchronous
// endpoints — large-prompt LLM calls on slow self-hosted models
// routinely take 5–8 minutes per call. The dispatcher below raises
// both caps to 20 minutes as a safety belt for any handler that
// hasn't migrated to an async-job pattern. Browser-side fetch has
// no comparable timeout, so raising the proxy is sufficient
// end-to-end.
const proxyTimeoutMs = 20 * 60_000;
const longRunningProxy = new Agent({
  headersTimeout: proxyTimeoutMs,
  bodyTimeout: proxyTimeoutMs,
});

// Force Node.js runtime so the undici Agent is usable. Edge runtime
// uses a different fetch implementation that doesn't honour the
// dispatcher option.
export const runtime = 'nodejs';

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // Only proxy /api/* requests (not /health or other dashboard routes)
  if (!pathname.startsWith('/api/')) {
    return NextResponse.next();
  }

  const apiUrl = process.env.API_URL || 'http://localhost:8080';
  const targetUrl = `${apiUrl}${pathname}${search}`;

  // Forward the request to the backend API. Use undici directly with
  // the long-timeout dispatcher so headersTimeout / bodyTimeout
  // accommodate multi-minute LLM calls.
  const headers = new Headers(request.headers);
  // Remove host header (will be set by fetch to the target)
  headers.delete('host');
  // `Expect: 100-continue` is an agreement between the client and whoever
  // reads its body — here, this dashboard, whose HTTP server has already
  // answered the continue and buffered the body. Forwarding the expectation
  // asks the API to negotiate a handshake for a body that is about to be sent
  // unconditionally, and undici refuses to send such a request at all
  // (`UND_ERR_NOT_SUPPORTED`), so any client that negotiates 100-continue —
  // curl does for a body over 1 MB, as do several SDKs — could not upload
  // through the proxy whatever the size cap allowed.
  headers.delete('expect');

  // undici's HeadersInit / BodyInit types are nominally distinct
  // from the global lib.dom equivalents even though they accept the
  // same runtime values. The casts narrow the type mismatch only —
  // we pass the `Headers` instance and the original `ReadableStream`
  // (or `null` → `undefined` for body-less methods) verbatim so
  // multi-value headers (cookies in, `Set-Cookie` out) and streamed
  // request bodies (POST/PUT/PATCH) round-trip without lossy
  // conversion.
  //
  // A rejection here — the API unreachable, a socket reset, a body that no
  // longer matches the `Content-Length` sent with it — would otherwise escape
  // the middleware and be answered by Next.js's generic plain-text 500 page,
  // where every caller in lib/api.ts expects the API's JSON error shape. Map
  // it to that shape instead (see lib/proxyError.ts).
  let response: Awaited<ReturnType<typeof undiciFetch>>;
  try {
    response = await undiciFetch(targetUrl, {
      method: request.method,
      headers: headers as unknown as UndiciHeadersInit,
      body: (request.body ?? undefined) as unknown as UndiciBodyInit | undefined,
      duplex: 'half',
      dispatcher: longRunningProxy,
    });
  } catch (err) {
    // The client is told a code and nothing more, so this line is the only
    // record of why a proxied request failed. Keep it in the dashboard's logs.
    console.error(`API proxy ${request.method} ${pathname} failed:`, err);
    const { status, body } = proxyErrorResponse(err);
    return NextResponse.json(body, { status });
  }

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

export const config = {
  // Only run middleware on /api/* paths
  matcher: '/api/:path*',
};
