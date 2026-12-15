/**
 * The largest request body the dashboard accepts on `/api/*`.
 *
 * Next.js buffers the body of a middleware-matched request up to
 * `experimental.proxyClientMaxBodySize` and forwards a truncated body — still
 * carrying the original `Content-Length` — past that cap. `next.config.ts`
 * sets the option from this constant and `lib/apiProxy.ts` refuses an
 * over-cap request against it, so the two cannot disagree: a second copy of
 * the number is exactly what would let the proxy forward a body it had
 * already decided not to buffer.
 *
 * 128 MB sits above the largest body the API accepts, with room for multipart
 * overhead. It is not configurable at runtime: `output: "standalone"` resolves
 * the Next.js configuration into the image, so changing it means rebuilding
 * the dashboard (see docs/reference/configuration.md#dashboard).
 */
export const PROXY_CLIENT_MAX_BODY_BYTES = 128 * 1024 * 1024;
