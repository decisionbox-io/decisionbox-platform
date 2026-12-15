import { NextRequest, NextResponse } from 'next/server';
import {
  Agent,
  fetch as undiciFetch,
  type BodyInit as UndiciBodyInit,
  type HeadersInit as UndiciHeadersInit,
} from 'undici';
import { proxyErrorResponse, requestTooLargeResponse } from '@/lib/proxyError';
import { PROXY_CLIENT_MAX_BODY_BYTES } from '@/lib/proxyLimits';

// Server-side proxy for /api/*, called by the middleware. Reads API_URL at
// request time (not build time) so the browser never talks to the API
// directly and one image works in every environment:
//
//   API_URL=http://decisionbox-api:8080  (K8s cluster-internal)
//   API_URL=http://localhost:8080         (local dev, default)
//
// It lives here rather than inline in middleware.ts so it can be driven
// directly by a test: a middleware module is reachable only through Next's
// own entry point, while this is an ordinary function that takes a request
// and returns a response.
//
// Long-running requests:
//
// Node's global fetch is undici, which defaults headersTimeout and
// bodyTimeout to 5 minutes. That cap kills long synchronous endpoints —
// large-prompt LLM calls on slow self-hosted models routinely take 5–8
// minutes per call. The dispatcher below raises both caps to 20 minutes as a
// safety belt for any handler that hasn't migrated to an async-job pattern.
// Browser-side fetch has no comparable timeout, so raising the proxy is
// sufficient end-to-end.
const proxyTimeoutMs = 20 * 60_000;
const longRunningProxy = new Agent({
  headersTimeout: proxyTimeoutMs,
  bodyTimeout: proxyTimeoutMs,
});

export async function proxyApiRequest(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;
  const apiUrl = process.env.API_URL || 'http://localhost:8080';
  const targetUrl = `${apiUrl}${pathname}${search}`;

  // Refuse a body the dashboard has already decided not to buffer rather than
  // forwarding one Next.js is about to truncate. Past the cap the API would be
  // asked to act on a body that cannot arrive whole, and a handler that
  // answers before reading its body would act on the fragment. The declared
  // length is the client's own claim — which is all undici has to go on too —
  // so a body that under-runs it is still caught on the way out, below.
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > PROXY_CLIENT_MAX_BODY_BYTES) {
    const { status, body } = requestTooLargeResponse();
    return NextResponse.json(body, { status });
  }

  const headers = new Headers(request.headers);
  // Remove host header (will be set by fetch to the target)
  headers.delete('host');
  // `Expect: 100-continue` and `Transfer-Encoding: chunked` are both
  // agreements about how a body reaches its immediate recipient — here, this
  // dashboard, whose HTTP server has already settled both and buffered the
  // body. undici frames the outgoing request itself and refuses one that
  // arrives pre-framed: a forwarded expectation makes it throw
  // `UND_ERR_NOT_SUPPORTED` and a forwarded transfer-encoding
  // `UND_ERR_INVALID_ARG`, both before the request leaves. So an upload from
  // any client that negotiates 100-continue (curl does for a body over 1 MB)
  // or streams a body of unknown length (a `fetch` with a ReadableStream)
  // could not get through the proxy at all, whatever the size cap allowed —
  // and it was reported as an API that could not be reached. The response's
  // own transfer-encoding is dropped further down for the same reason.
  headers.delete('expect');
  headers.delete('transfer-encoding');
  // undici's HeadersInit / BodyInit types are nominally distinct from the
  // global lib.dom equivalents even though they accept the same runtime
  // values. The casts narrow the type mismatch only — we pass the `Headers`
  // instance and the original `ReadableStream` (or `null` → `undefined` for
  // body-less methods) verbatim so multi-value headers (cookies in,
  // `Set-Cookie` out) and streamed request bodies (POST/PUT/PATCH) round-trip
  // without lossy conversion.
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
    // record of why a proxied request failed — keep it in the dashboard's
    // logs. The request line is attacker-controlled, so strip `\r`, `\n` and
    // the other control characters out of it first: a log line is read by
    // people and by log tooling, and neither should be handed a forged second
    // entry. (The URL parser percent-encodes these on the way in, so this is
    // the belt to that brace, at the one point the path is interpolated into
    // text nothing else will escape.)
    const requestLine = `${request.method} ${pathname}`.replace(
      /[\r\n\u0000-\u001F\u007F]/g,
      '',
    );
    console.error(`API proxy ${requestLine} failed:`, err);
    const { status, body } = proxyErrorResponse(err);
    return NextResponse.json(body, { status });
  }

  // Forward the response back to the client. Construct the Headers from the
  // undici response directly so repeated headers (Set-Cookie is the canonical
  // case) preserve every value.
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
