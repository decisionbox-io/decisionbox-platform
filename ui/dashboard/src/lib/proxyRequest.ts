/**
 * What the `/api/*` proxy does to a request on its way past.
 *
 * Apart from the forwarding itself because a deployment may ship its own proxy
 * while inheriting `lib/` — and because this cannot be driven through a
 * request in a test (see below).
 */

/**
 * Strips the control characters out of a value before it goes into a log line.
 *
 * A log line is read by people and by log tooling, and neither should be
 * handed a forged second entry by something an attacker chose. The request
 * line is the one piece of the request the proxy interpolates into text that
 * nothing downstream will escape for it.
 *
 * Exported for its own test: the URL parser percent-encodes these on the way
 * in, so a request cannot currently reach the log site carrying one, and a
 * test driven through a request would pass with this function removed.
 */
export function logSafe(value: string): string {
  return value.replace(/[\r\n\u0000-\u001F\u007F]/g, '');
}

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
