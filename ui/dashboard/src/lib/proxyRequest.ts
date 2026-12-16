/**
 * What the `/api/*` proxy has to know about a request before forwarding it.
 *
 * Apart from the forwarding itself because a deployment may ship its own proxy
 * while inheriting `lib/`, and so this is testable on its own.
 */

/**
 * Whether a `Transfer-Encoding` names only codings Node has already decoded.
 *
 * Node decodes `chunked`, and nothing else — `gzip, chunked` arrives with the
 * chunk framing removed, the compressed bytes untouched and the header still
 * saying both. So only a header naming `chunked` alone may be dropped on the
 * way out; anything else describes a body the proxy would be misrepresenting.
 *
 * An absent or blank header names nothing and so has nothing undecoded in it.
 */
export function isDecodedTransferCoding(value: string | null): boolean {
  if (value === null || value.trim() === '') {
    return true;
  }
  return value
    .split(',')
    .every((coding) => coding.trim().toLowerCase() === 'chunked');
}

/**
 * The headers that describe this hop rather than the request, and so must not
 * be forwarded: the fixed set from RFC 9110 §7.6.1, plus whatever `Connection`
 * nominates — the header exists precisely to name further headers that end at
 * the recipient.
 *
 * A proxy is specified to drop these, and here it is also load-bearing. The
 * runtime frames and pools the outgoing request itself and refuses one that
 * arrives pre-framed: forwarding `expect` throws `UND_ERR_NOT_SUPPORTED`, and
 * `transfer-encoding`, `keep-alive` or `upgrade` throw `UND_ERR_INVALID_ARG`,
 * all before the request leaves — which read as an API that was down. Which
 * exact values a given runtime refuses differs (this proxy runs under Node on
 * some deployments and the Edge runtime on others), so the whole hop-by-hop set
 * goes rather than the subset one runtime happens to reject.
 */
const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  // Not in §7.6.1's list, but settled with this hop all the same: the body it
  // negotiates has already been read here.
  'expect',
];

/** Removes every hop-by-hop header, `Connection`'s nominations included. */
export function stripHopByHopHeaders(headers: Headers): void {
  const nominated = (headers.get('connection') ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  for (const name of [...HOP_BY_HOP, ...nominated]) {
    headers.delete(name);
  }
}
