import type { ApiResponseBody } from '@/lib/api';
import { PROXY_CLIENT_MAX_BODY_BYTES } from '@/lib/proxyRequest';

/**
 * Error shaping for the dashboard's `/api/*` proxy.
 *
 * A rejected upstream call escapes the middleware and Next.js answers with its
 * plain-text 500 page, where every caller in `lib/api.ts` reads `error` /
 * `code` / `details` off the API's own JSON. These map one onto the other.
 */
/** The API's error shape, with the two fields a failure always sets. */
type ProxyErrorBody = ApiResponseBody & {
  error: string;
  code: string;
};

/** A status plus the body to send with it. The caller builds the response. */
interface ProxyErrorResponse {
  status: number;
  body: ProxyErrorBody;
}

/**
 * `501` is what RFC 9110 §15.6.2 gives a recipient that does not implement a
 * coding it was sent. The message says to send the body uncompressed rather
 * than to use `Content-Encoding`: nothing downstream decompresses one either.
 */
export function unsupportedTransferCodingResponse(): ProxyErrorResponse {
  return {
    status: 501,
    body: {
      error:
        'This request uses a transfer coding the dashboard cannot forward. Only ' +
        'chunked is supported; send the body uncompressed.',
      code: 'proxy_unsupported_transfer_coding',
    },
  };
}

// undici's code for a body that did not match its `Content-Length`. Usually a
// body Next.js truncated at the ceiling; an abandoned upload reads the same.
const CONTENT_LENGTH_MISMATCH = 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH';

/**
 * Refused before the API is contacted, so nothing was truncated and nothing
 * sent — only a declared length can be caught this way (see `lib/apiProxy.ts`).
 */
export function requestTooLargeResponse(): ProxyErrorResponse {
  return {
    status: 413,
    body: {
      error:
        `This request is larger than the ${PROXY_CLIENT_MAX_BODY_BYTES / 1024 / 1024} MB ` +
        'the dashboard accepts, so it was not sent to the DecisionBox API.',
      code: 'proxy_request_too_large',
    },
  };
}

/**
 * undici reports a failure as `TypeError: fetch failed` with the real error on
 * `cause`, so the code sits on either. Only the code travels to the client —
 * the message can carry the API's cluster-internal address.
 */
function transportCode(err: unknown): string | undefined {
  const at = (v: unknown) => (v as { code?: unknown } | null | undefined)?.code;
  const code = at(err) ?? at((err as { cause?: unknown } | null | undefined)?.cause);
  return typeof code === 'string' && code !== '' ? code : undefined;
}

/**
 * A truncated or abandoned body is `413`, not a gateway error: the API was
 * never asked. Everything else is `502` — the request may well have left.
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
        code: 'proxy_incomplete_body',
        details: code,
      },
    };
  }

  return {
    status: 502,
    body: {
      // Deliberately not "try again": the API writes before it answers, so a
      // dropped socket may already have committed. Say only what is known.
      error:
        'The dashboard got no answer from the DecisionBox API, so whether this ' +
        'request was carried out is unknown — check before sending it again. If ' +
        'it keeps happening, check that the API is running and reachable from ' +
        'the dashboard.',
      code: 'proxy_upstream_unreachable',
      ...(code ? { details: code } : {}),
    },
  };
}
