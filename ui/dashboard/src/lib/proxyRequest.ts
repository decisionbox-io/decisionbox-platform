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
