import type { ApiResponseBody } from '@/lib/api';
import { PROXY_CLIENT_MAX_BODY_BYTES } from '@/lib/proxyLimits';

/**
 * Error shaping for the dashboard's `/api/*` proxy.
 *
 * `lib/apiProxy.ts` forwards every dashboard request to the API with undici.
 * When that call rejects — the API is unreachable, the connection drops
 * mid-request, or the forwarded body did not match its declared
 * `Content-Length` — the rejection escapes the middleware and Next.js answers
 * with its generic plain-text 500 page. Every caller in `lib/api.ts` reads
 * `error` / `code` / `details` off the API's own JSON response shape
 * (`services/api/internal/handler/response.go`), so a plain-text body reaches
 * the user as a bare "API error: 500" with nothing to act on.
 *
 * This module maps a thrown proxy error onto that same shape. It is kept
 * apart from the forwarding itself so a deployment that ships its own proxy
 * can still answer in one voice — and so the mapping is testable on its own.
 */

/**
 * The API's error response shape. `error` and `code` are always populated
 * here, which `ApiResponseBody` leaves optional because the API omits them on
 * success.
 */
export type ProxyErrorBody = ApiResponseBody & {
  error: string;
  code: string;
};

/** A status plus the body to send with it. The caller builds the response. */
export interface ProxyErrorResponse {
  status: number;
  body: ProxyErrorBody;
}

/** The request was larger than the dashboard accepts; the API was not asked. */
export const PROXY_ERROR_CODE_REQUEST_TOO_LARGE = 'proxy_request_too_large';

/**
 * The forwarded body did not match the `Content-Length` sent with it, so the
 * API never received the request the client made.
 */
export const PROXY_ERROR_CODE_INCOMPLETE_BODY = 'proxy_incomplete_body';

/** The proxy could not complete a request to the API at all. */
export const PROXY_ERROR_CODE_UPSTREAM_UNREACHABLE = 'proxy_upstream_unreachable';

/** The request named a transfer coding the proxy cannot forward. */
export const PROXY_ERROR_CODE_UNSUPPORTED_TRANSFER_CODING =
  'proxy_unsupported_transfer_coding';

/**
 * The answer to a request whose `Transfer-Encoding` names more than `chunked`.
 *
 * Node decodes `chunked` and nothing else. Handed `gzip, chunked` it strips
 * the chunk framing and passes the compressed bytes through with the header
 * intact, so forwarding the body with that header removed would hand the API
 * gzip described as whatever `Content-Type` says — and a handler that
 * tolerates a decode error would act on its defaults instead of failing.
 * Refused rather than mis-described. `501` is what RFC 9110 §15.6.2 gives a
 * recipient that does not implement a coding it was sent.
 */
export function unsupportedTransferCodingResponse(): ProxyErrorResponse {
  return {
    status: 501,
    body: {
      error:
        'This request uses a transfer coding the dashboard cannot forward. Only ' +
        'chunked is supported; compress the body with Content-Encoding instead.',
      code: PROXY_ERROR_CODE_UNSUPPORTED_TRANSFER_CODING,
    },
  };
}

/** The client went away, so the request to the API was cancelled. */
export const PROXY_ERROR_CODE_CLIENT_DISCONNECTED = 'proxy_client_disconnected';

/**
 * The answer to a request the client abandoned.
 *
 * Carried for the shape's sake rather than for a reader: by the time this is
 * built the socket it would travel on is gone. It exists so the one path that
 * is nobody's fault is not logged and counted as an API that failed.
 */
export function clientDisconnectedResponse(): ProxyErrorResponse {
  return {
    status: 499,
    body: {
      error: 'The client disconnected before the DecisionBox API answered.',
      code: PROXY_ERROR_CODE_CLIENT_DISCONNECTED,
    },
  };
}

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

/** Whole megabytes, for a message a person reads. */
function megabytes(bytes: number): string {
  return `${Math.floor(bytes / (1024 * 1024))} MB`;
}

/**
 * The answer to a request whose declared `Content-Length` is over the cap.
 *
 * Refused before the API is contacted, so it is a plain "too large" — nothing
 * was truncated and nothing was sent. A handler that answers before reading
 * its body would otherwise have acted on a fragment of one.
 *
 * Only a request that declares its length can be refused this way; see
 * `lib/apiProxy.ts` for what a body that declares none can and cannot be held
 * to.
 */
export function requestTooLargeResponse(): ProxyErrorResponse {
  return {
    status: 413,
    body: {
      error:
        `This request is larger than the ${megabytes(PROXY_CLIENT_MAX_BODY_BYTES)} ` +
        'the dashboard accepts, so it was not sent to the DecisionBox API.',
      code: PROXY_ERROR_CODE_REQUEST_TOO_LARGE,
    },
  };
}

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
 * wrong with the API, and it never received the request the client made.
 * Everything else — connection refused, DNS failure, a reset socket, a
 * timeout from the dispatcher — is a `502`, because the request may well have
 * left even though no answer came back.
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
      // Deliberately not "try again": a socket that drops after the API has
      // committed a write looks identical from here to one that never carried
      // the request, and the API creates before it answers — so a retry on
      // this message's word can duplicate what it already did. Say what is
      // known, which is that no answer came back.
      error:
        'The dashboard got no answer from the DecisionBox API, so whether this ' +
        'request was carried out is unknown — check before sending it again. If ' +
        'it keeps happening, check that the API is running and reachable from ' +
        'the dashboard.',
      code: PROXY_ERROR_CODE_UPSTREAM_UNREACHABLE,
      ...(code ? { details: code } : {}),
    },
  };
}
