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
  // forwarding one Next.js is about to truncate. Past the ceiling the API
  // would be asked to act on a body that cannot arrive whole, and a handler
  // that answers before reading its body would act on the fragment. A body
  // that then under-runs the length it declared is caught on the way out, by
  // undici, and answered as `proxy_incomplete_body`.
  //
  // This is the declared length, which is all the proxy has. A request that
  // declares none — a chunked upload, a `fetch` with a `ReadableStream` —
  // cannot be held to the ceiling here or anywhere downstream: Next.js
  // truncates it before the middleware is reached (measured at 134,201,334
  // bytes of a 160 MB upload, under the ceiling rather than at it), and
  // because the proxy re-frames the outgoing request the API receives a short
  // body with nothing marking it short. What stands between that and a stored
  // fragment is the ceiling sitting above the largest body the API accepts, so
  // a truncated one is over the API's own limit and refused by it. See
  // docs/reference/configuration.md#dashboard and #653.
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > PROXY_CLIENT_MAX_BODY_BYTES) {
    const { status, body } = requestTooLargeResponse();
    return NextResponse.json(body, { status });
  }

  const headers = new Headers(request.headers);
  // Remove host header (will be set by fetch to the target)
  headers.delete('host');
  // Four headers describe this hop rather than the request: how the body is
  // framed (`transfer-encoding`), whether its sending was negotiated
  // (`expect`), how the connection is reused (`keep-alive`), whether it is to
  // become something else (`upgrade`). All four were settled with this
  // dashboard, whose HTTP server has already answered them and buffered the
  // body — and undici frames and pools the outgoing request itself, so it
  // throws on every one of them before the request even leaves
  // (`UND_ERR_NOT_SUPPORTED` for the expectation, `UND_ERR_INVALID_ARG` for
  // the other three). Each therefore took out an entire class of client,
  // whatever the size cap allowed, and every one of them read as an API that
  // was down: a client that negotiates 100-continue (curl, for any body over
  // 1 MB), one that streams a body of unknown length (a `fetch` with a
  // `ReadableStream`), one that spells out its keep-alive terms. Dropping
  // them is also what RFC 9110 §7.6.1 asks a proxy to do.
  //
  // `transfer-encoding` comes with a condition, though: it may only be dropped
  // once Node has decoded everything it names, and Node decodes `chunked`
  // alone. A chain it does not implement arrives with the chunk framing
  // stripped and the rest of the body untouched, so dropping the header would
  // describe — say — gzip bytes as whatever `Content-Type` claims. undici
  // refused such a request on our behalf until this proxy began stripping the
  // header, so refuse it here rather than forward a body the API would read
  // wrong.
  //
  // (The response's own transfer-encoding is dropped further down, for
  // Next.js's sake rather than undici's.)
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
      // The client's cancellation is deliberately NOT forwarded. Doing so
      // leaves an abandoned upload running upstream with nobody to read it,
      // which is a real cost — but net/http cancels a handler's context the
      // moment its client disconnects, and several of this API's mutating
      // handlers commit in steps that are not safe to interrupt: a re-index
      // locks the project before its cleanup, a run cancellation kills the
      // agent before recording it, a project update retires credentials after
      // saving the configuration that stopped using them. Forwarding
      // cancellation would make a closed browser tab decide where each of
      // those stops. The handlers come first; see #655.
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
    // The transport code goes in the line itself, not left to the formatter to
    // dig out of the error: a rejected fetch carries it on a non-enumerable
    // `cause`, which the Edge runtime's console formatter drops entirely —
    // printing `Error: fetch failed` and a stack, with no ECONNREFUSED in
    // sight. Without it the one record of why a proxied request failed cannot
    // tell a refused connection from a body that did not match its length.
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
