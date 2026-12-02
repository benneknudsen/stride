import { withSentryConfig } from "@sentry/nextjs";
import type { NextConfig } from "next";
// Relative, not the "@/" alias: next.config.ts is loaded outside the app's
// module resolution, so the tsconfig paths don't apply here.
import {
  DEMO_HOME_REWRITE_TARGET,
  DEMO_HOME_ROUTE,
  LEGACY_COACH_ROUTE,
  ROUTES,
} from "./lib/routes";

/**
 * The Content-Security-Policy is set in `proxy.ts`, not here: it carries a
 * per-request nonce, and `headers()` below can only emit static values. The
 * headers below are request-independent, so they stay static.
 */

/** Applied to every response — see issue #46. */
const securityHeaders = [
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "X-DNS-Prefetch-Control", value: "on" },
];

const nextConfig: NextConfig = {
  images: {
    // Strava athlete avatars (session.user.image, #187). Strava serves the
    // profile image from its CloudFront CDN (dgalywyr863hv.cloudfront.net) and,
    // for athletes who linked Facebook, from graph.facebook.com; older accounts
    // still surface *.strava.com URLs.
    //
    // #369: the host is verified two ways — `dig +short dgalywyr863hv.cloudfront.net`
    // resolves to a real address, and public Strava profiles use
    // `https://dgalywyr863hv.cloudfront.net/pictures/athletes/<id>/<pid>/<n>/medium.jpg`.
    // The old `dgtbsa32eaptv.cloudfront.net` had no A-record, so every request
    // through the optimizer failed.
    //
    // #358: the host is listed by name, not as a `*.cloudfront.net` wildcard.
    // /_next/image is same-origin and the CSP allows `'self'`, so a wildcard
    // would turn the optimizer into a proxy for every CloudFront distribution.
    // Keep it concrete; do not reintroduce a wildcard.
    remotePatterns: [
      { protocol: "https", hostname: "dgalywyr863hv.cloudfront.net" },
      { protocol: "https", hostname: "*.strava.com" },
      { protocol: "https", hostname: "graph.facebook.com" },
    ],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
  /**
   * Issue #86 — the coach used to live at two overlapping routes. `/dashboard/coach`
   * (the one the NavBar and BottomTabBar point at, so the tab marker works) is now
   * the only one; the old `/coach` links permanently redirect here.
   */
  async redirects() {
    return [
      {
        source: LEGACY_COACH_ROUTE,
        destination: ROUTES.COACH,
        permanent: true,
      },
    ];
  },
  /**
   * The public demo lives at the clean `/demo` (every link uses DEMO_HOME_ROUTE),
   * but the page itself is the front page reading `?demo=1` — a rewrite, not a
   * redirect, so the browser keeps the pretty URL and there is still only one
   * page implementation (#100's concern). Old `/?demo=1` links keep working
   * since the front page reads the query either way.
   */
  async rewrites() {
    return [
      {
        source: DEMO_HOME_ROUTE,
        destination: DEMO_HOME_REWRITE_TARGET,
      },
    ];
  },
};

// Wraps the config so Sentry can upload source maps and auto-instrument the app
// (#178). Options are kept minimal: `silent` in CI keeps build logs clean, and
// source-map upload only activates when SENTRY_AUTH_TOKEN/org/project are set,
// so builds without those env vars stay green.
export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  silent: !process.env.CI,
  // Widen the client bundle upload but skip framework internals' noise.
  widenClientFileUpload: true,
  // Route Sentry requests through the app to dodge ad-blockers.
  tunnelRoute: "/monitoring",
});
