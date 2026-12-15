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
