/**
 * The largest request body the dashboard accepts on `/api/*`.
 *
 * `next.config.ts` passes this to `experimental.proxyClientMaxBodySize` and
 * `lib/apiProxy.ts` refuses an over-ceiling request against it, so the two
 * cannot disagree. Fixed at build time: `output: "standalone"` resolves the
 * Next.js config into the image, so there is no env var for it.
 */
export const PROXY_CLIENT_MAX_BODY_BYTES = 128 * 1024 * 1024;
