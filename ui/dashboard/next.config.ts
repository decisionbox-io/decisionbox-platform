import type { NextConfig } from "next";
import { version as pkgVersion } from "./package.json";

// Build metadata for the System page. The Docker build sets
// DASHBOARD_VERSION / DASHBOARD_BUILD_DATE; outside Docker (local
// `npm run build`) the version falls back to package.json. These are
// inlined into the client bundle as NEXT_PUBLIC_* at build time.
const nextConfig: NextConfig = {
  output: "standalone",
  // The middleware proxying /api/* buffers request bodies up to this size and
  // forwards a truncated body past it (a 500 on every larger upload). 128mb
  // clears the API's 100 MB per-file cap with room for multipart overhead.
  experimental: { proxyClientMaxBodySize: "128mb" },
  env: {
    NEXT_PUBLIC_DASHBOARD_VERSION: process.env.DASHBOARD_VERSION || pkgVersion,
    // "unknown" mirrors the Go images' unstamped default so every
    // component reports a build date consistently on the System page.
    NEXT_PUBLIC_DASHBOARD_BUILD_DATE: process.env.DASHBOARD_BUILD_DATE || "unknown",
  },
};

export default nextConfig;
