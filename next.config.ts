import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

const SUPABASE_ORIGIN = "https://qkgakhluqruqoifknprg.supabase.co";

/**
 * Content-Security-Policy, sent REPORT-ONLY (security audit SEC-07): the
 * browser logs what it would have blocked (DevTools console) and blocks
 * nothing, so no tracker, image or the PayFast hand-off can break while the
 * list is proven against real traffic. Rename the header to
 * Content-Security-Policy only once it reports clean.
 *
 * Each origin is here because the code (or the dashboard-configured service
 * the code loads) uses it.
 */
const cspDirectives: Record<string, string[]> = {
  "default-src": ["'self'"],
  "script-src": [
    "'self'",
    // Next.js inlines its bootstrap scripts, and the GA, Meta Pixel and
    // Klaviyo snippets are inline by design (see components/analytics).
    // Dropping this needs per-request nonces.
    "'unsafe-inline'",
    // React's dev tooling evals; production never does.
    ...(isDev ? ["'unsafe-eval'"] : []),
    "https://*.googletagmanager.com", // gtag.js (GoogleAnalytics.tsx)
    "https://connect.facebook.net", // fbevents.js (MetaPixel.tsx)
    "https://*.klaviyo.com", // klaviyo.js and the chunks it loads (Klaviyo.tsx)
    "https://static.cloudflareinsights.com", // Cloudflare Web Analytics, if on
  ],
  "style-src": [
    "'self'",
    "'unsafe-inline'", // React style attributes, Klaviyo's injected styles
    "https://*.klaviyo.com", // signup-form stylesheets
    "https://fonts.googleapis.com", // web fonts a Klaviyo form may use
  ],
  "img-src": [
    "'self'",
    "data:",
    "blob:", // admin image-upload previews
    SUPABASE_ORIGIN, // product, category and campaign images (Storage)
    "https://images.unsplash.com", // next.config images.remotePatterns
    "https://*.cdninstagram.com", // "As Seen On You" feed (lib/instagram.ts)
    "https://*.fbcdn.net", // Instagram video thumbnails
    "https://behold.pictures", // Behold-hosted copies of the same feed
    "https://*.google-analytics.com",
    "https://*.googletagmanager.com",
    "https://*.g.doubleclick.net", // GA4 with Google Signals
    "https://*.google.com",
    "https://*.google.co.za",
    "https://www.facebook.com", // Meta Pixel beacon + <noscript> pixel
    "https://*.klaviyo.com",
    "https://d3k81ch9hvuctc.cloudfront.net", // Klaviyo-hosted form images
  ],
  "font-src": [
    "'self'", // next/font self-hosts the Google fonts at build time
    "https://fonts.gstatic.com", // web fonts a Klaviyo form may use
    "https://*.klaviyo.com",
  ],
  "connect-src": [
    "'self'", // /api/*, RSC requests, the analytics collector beacon
    SUPABASE_ORIGIN, // REST + Auth from the browser clients
    "https://*.google-analytics.com",
    "https://*.analytics.google.com",
    "https://*.googletagmanager.com",
    "https://*.g.doubleclick.net",
    "https://*.google.com",
    "https://*.google.co.za",
    "https://www.facebook.com",
    "https://connect.facebook.net",
    "https://*.klaviyo.com", // a.klaviyo.com, fast.a.klaviyo.com, static-forms...
    "https://cloudflareinsights.com",
  ],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
  // The checkout posts a hidden form to PayFast's hosted payment page
  // (CheckoutClient.tsx, lib/payfast.ts).
  "form-action": [
    "'self'",
    "https://www.payfast.co.za",
    "https://sandbox.payfast.co.za",
  ],
  "frame-ancestors": ["'self'"],
};

const contentSecurityPolicy = Object.entries(cspDirectives)
  .map(([directive, sources]) => `${directive} ${sources.join(" ")}`)
  .join("; ");

/**
 * Security headers for every Worker-rendered response (security audit
 * SEC-04 / SEC-07). Files Cloudflare serves straight from .open-next/assets
 * never reach Next, so public/_headers repeats this set under `/*`. Keep the
 * two in step; src/security-headers.test.ts fails if they drift.
 */
const securityHeaders: { key: string; value: string }[] = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  // SAMEORIGIN rather than DENY: nothing frames the site today, and this
  // keeps the door open for the site framing its own pages.
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  // Already every modern browser's default; stated so older ones match.
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Nothing on the site, including the third-party scripts, uses these.
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
  // Six months, this host only: no includeSubDomains, no preload, so it can
  // still be wound back. Browsers ignore it on plain-HTTP responses, so it
  // changes nothing for an http visitor until they have loaded the site over
  // HTTPS once. Left out of `next dev`, where https://localhost would pin
  // every local port to HTTPS.
  ...(isDev
    ? []
    : [{ key: "Strict-Transport-Security", value: "max-age=15552000" }]),
  { key: "Content-Security-Policy-Report-Only", value: contentSecurityPolicy },
];

const nextConfig: NextConfig = {
  allowedDevOrigins: ["*.trycloudflare.com"],
  // Don't advertise the framework (x-powered-by: Next.js).
  poweredByHeader: false,
  images: {
    // Cloudflare Pages does not run Next.js image optimization — serve originals directly
    unoptimized: true,
    remotePatterns: [
      {
        protocol: "https",
        hostname: "images.unsplash.com",
      },
      {
        protocol: "https",
        hostname: "qkgakhluqruqoifknprg.supabase.co",
        pathname: "/storage/v1/object/public/**",
      },
    ],
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
