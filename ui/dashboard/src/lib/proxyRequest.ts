/**
 * Whether a `Transfer-Encoding` names only codings Node has already decoded.
 *
 * Node decodes `chunked` and nothing else: `gzip, chunked` arrives with the
 * framing removed and the compressed bytes intact, so dropping that header
 * would describe gzip as whatever `Content-Type` claims.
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
 * Hop-by-hop headers (RFC 9110 §7.6.1), which a proxy must not forward.
 *
 * Also load-bearing: the runtime frames and pools the outgoing request itself
 * and throws on one that arrives pre-framed, before it leaves — which reads as
 * an API that is down. Which values it refuses differs between Node and the
 * Edge runtime, so the whole set goes rather than one runtime's subset.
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
  // Not in §7.6.1, but settled with this hop too: its body is already read.
  'expect',
];

/** Removes them, including the ones `Connection` nominates. */
export function stripHopByHopHeaders(headers: Headers): void {
  const nominated = (headers.get('connection') ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  for (const name of [...HOP_BY_HOP, ...nominated]) {
    headers.delete(name);
  }
}
