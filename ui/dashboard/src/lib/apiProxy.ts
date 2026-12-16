import { NextRequest, NextResponse } from 'next/server';
import {
  Agent,
  fetch as undiciFetch,
  type BodyInit as UndiciBodyInit,
  type HeadersInit as UndiciHeadersInit,
} from 'undici';
import {
  proxyErrorResponse,
  requestTooLargeResponse,
  unsupportedTransferCodingResponse,
} from '@/lib/proxyError';
import { PROXY_CLIENT_MAX_BODY_BYTES } from '@/lib/proxyLimits';
import { isDecodedTransferCoding, stripHopByHopHeaders } from '@/lib/proxyRequest';

// Server-side proxy for /api/*, called by the middleware. Reads API_URL per
// request, not at build time, so one image works in every environment. Lives
// here rather than inline in middleware.ts so a test can drive it directly.
//
// undici defaults headersTimeout and bodyTimeout to 5 minutes, which cuts off
// long synchronous endpoints: a large-prompt LLM call on a slow self-hosted
// model routinely runs 5-8 minutes. 20 minutes is the safety belt until those
// move to an async-job pattern. Browser fetch has no comparable cap, so
// raising it here is enough end-to-end.
const proxyTimeoutMs = 20 * 60_000;
const longRunningProxy = new Agent({
  headersTimeout: proxyTimeoutMs,
  bodyTimeout: proxyTimeoutMs,
});

export async function proxyApiRequest(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;
  const apiUrl = process.env.API_URL || 'http://localhost:8080';
  const targetUrl = `${apiUrl}${pathname}${search}`;

  // Only a DECLARED length can be checked: Next.js truncates an over-ceiling
  // body before the middleware runs, so a chunked request cannot be held to
  // the ceiling here or anywhere downstream — #653.
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > PROXY_CLIENT_MAX_BODY_BYTES) {
    const { status, body } = requestTooLargeResponse();
    return NextResponse.json(body, { status });
  }

  const headers = new Headers(request.headers);
  // Remove host header (will be set by fetch to the target)
  headers.delete('host');
  if (!isDecodedTransferCoding(headers.get('transfer-encoding'))) {
    const { status, body } = unsupportedTransferCodingResponse();
    return NextResponse.json(body, { status });
  }
  stripHopByHopHeaders(headers);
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
      // No `signal`: several mutating API handlers commit in steps that are
      // not safe to interrupt, so forwarding the client's cancellation would
      // let a closed tab land mid-commit. Handlers first — #655.
    });
  } catch (err) {
    // The client is told a code and nothing more, so this line is the only
    // record of why a proxied request failed. Keep it in the dashboard's logs.
    //
    // The method and path are passed as parameters rather than interpolated:
    // they are attacker-controlled, and `%s` is what CodeQL recognises as the
    // barrier for writing request data into a log. Worth knowing what that does
    // and does not buy in Node, though — `util.format` substitutes the value
    // verbatim, newlines included, so this is not what would stop a forged
    // entry. What does is that `nextUrl.pathname` arrives percent-encoded and
    // the URL parser drops a raw CR/LF outright, so neither can reach here.
    const { status, body } = proxyErrorResponse(err);
    // The code goes in the line's own arguments: a rejected fetch carries it on
    // a non-enumerable `cause`, which the Edge runtime's console formatter
    // drops, leaving only `Error: fetch failed`.
    console.error(
      'API proxy %s %s failed (%s):',
      request.method,
      pathname,
      body.details ?? body.code,
      err,
    );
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
