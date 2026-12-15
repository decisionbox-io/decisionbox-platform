/**
 * Error shaping for the dashboard's `/api/*` proxy.
 *
 * `src/middleware.ts` forwards every dashboard request to the API with undici.
 * When that call rejects — the API is unreachable, the connection drops
 * mid-request, or the forwarded body did not match its declared
 * `Content-Length` — the rejection escapes the middleware and Next.js answers
 * with its generic plain-text 500 page. Every caller in `lib/api.ts` reads
 * `error` / `code` / `details` off the API's own JSON response shape
 * (`services/api/internal/handler/response.go`), so a plain-text body reaches
 * the user as a bare "API error: 500" with nothing to act on.
 *
 * This module maps a thrown proxy error onto that same shape. It lives in
 * `lib/` rather than inside the middleware because a deployment may replace
 * `middleware.ts` with its own copy while still inheriting `lib/` — one
 * implementation, so the proxy answers the same way wherever it runs.
 */

/** The API's error response shape, as `lib/api.ts` reads it back. */
export interface ProxyErrorBody {
  error: string;
  code: string;
  details?: string;
}

/** A status plus the body to send with it. The caller builds the response. */
export interface ProxyErrorResponse {
  status: number;
  body: ProxyErrorBody;
}

/**
 * The forwarded body did not match the `Content-Length` sent with it, so the
 * API never received the request the client made.
 */
export const PROXY_ERROR_CODE_INCOMPLETE_BODY = 'proxy_incomplete_body';

/** The proxy could not complete a request to the API at all. */
export const PROXY_ERROR_CODE_UPSTREAM_UNREACHABLE = 'proxy_upstream_unreachable';

/**
 * undici's identifier for "the request body length does not match the
 * Content-Length header". Behind this proxy the usual cause is the body being
 * truncated before it ever left the dashboard: Next.js buffers the body of a
 * middleware-matched request up to `experimental.proxyClientMaxBodySize`
 * (`next.config.ts`) and forwards a truncated body — still carrying the
 * original `Content-Length` — past that cap. An upload the client abandoned
 * part-way reads the same from here, which is why the message names both.
 */
const CONTENT_LENGTH_MISMATCH = 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH';

/**
 * Reads the transport error code off a rejected fetch. undici reports the
 * failure as `TypeError: fetch failed` and hangs the real error off `cause`,
 * so the code sits on either the thrown value or that cause.
 *
 * Only the code is ever returned. The message is not: it can carry the API's
 * cluster-internal address, which belongs in the dashboard's logs rather than
 * in a response to a browser.
 */
function transportCode(err: unknown): string | undefined {
  const cause = (err as { cause?: unknown } | null | undefined)?.cause;
  for (const candidate of [err, cause]) {
    const code = (candidate as { code?: unknown } | null | undefined)?.code;
    if (typeof code === 'string' && code !== '') {
      return code;
    }
  }
  return undefined;
}

/**
 * Maps a rejected proxy fetch onto the API's error shape.
 *
 * A truncated or abandoned body answers `413`, not a gateway error: nothing is
 * wrong with the API, and it was never asked. Everything else — connection
 * refused, DNS failure, a reset socket, a timeout from the dispatcher — is a
 * `502`, because the request did leave and the API did not answer it.
 */
export function proxyErrorResponse(err: unknown): ProxyErrorResponse {
  const code = transportCode(err);

  if (code === CONTENT_LENGTH_MISMATCH) {
    return {
      status: 413,
      body: {
        error:
          'The request body did not reach the DecisionBox API in full. An upload ' +
          'larger than the dashboard accepts is the usual cause; an upload that ' +
          'was interrupted before it finished is the other.',
        code: PROXY_ERROR_CODE_INCOMPLETE_BODY,
        details: code,
      },
    };
  }

  return {
    status: 502,
    body: {
      error:
        'The dashboard could not reach the DecisionBox API. Try again; if it keeps ' +
        'happening, check that the API is running and reachable from the dashboard.',
      code: PROXY_ERROR_CODE_UPSTREAM_UNREACHABLE,
      ...(code ? { details: code } : {}),
    },
  };
}
