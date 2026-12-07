import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";

// The security headers live in two places (security audit SEC-04 / SEC-07):
// next.config.ts headers() for Worker-rendered responses, and public/_headers
// for files Cloudflare serves straight from .open-next/assets. These tests
// keep the two identical and pin the values that must not drift.

type HeaderRule = { pattern: string; headers: { key: string; value: string }[] };

/** Minimal parser for the Cloudflare `_headers` format. */
function parseHeadersFile(text: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      rules.push({ pattern: line.trim(), headers: [] });
      continue;
    }
    const sep = line.indexOf(":");
    rules.at(-1)!.headers.push({
      key: line.slice(0, sep).trim(),
      value: line.slice(sep + 1).trim(),
    });
  }
  return rules;
}

const headersFile = readFileSync(
  fileURLToPath(new URL("../public/_headers", import.meta.url)),
  "utf8",
);
const fileRules = parseHeadersFile(headersFile);

async function configHeaders() {
  const rules = await nextConfig.headers!();
  expect(rules).toHaveLength(1);
  expect(rules[0].source).toBe("/:path*");
  return rules[0].headers;
}

function cspOf(headers: { key: string; value: string }[]): Map<string, string[]> {
  const csp = headers.find((h) => h.key === "Content-Security-Policy-Report-Only");
  expect(csp).toBeDefined();
  return new Map(
    csp!.value.split(";").map((part) => {
      const [directive, ...sources] = part.trim().split(/\s+/);
      return [directive, sources] as [string, string[]];
    }),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("next.config security headers", () => {
  it("sends the agreed header set on every path", async () => {
    const headers = await configHeaders();
    const byKey = Object.fromEntries(headers.map((h) => [h.key, h.value]));
    expect(byKey).toMatchObject({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Strict-Transport-Security": "max-age=15552000",
    });
    expect(headers.map((h) => h.key)).toHaveLength(new Set(headers.map((h) => h.key)).size);
  });

  it("keeps HSTS to this host, without preload", async () => {
    const hsts = (await configHeaders()).find((h) => h.key === "Strict-Transport-Security")!;
    expect(hsts.value).not.toMatch(/includeSubDomains|preload/i);
  });

  it("only ever reports on the CSP, never enforces it", async () => {
    const keys = (await configHeaders()).map((h) => h.key.toLowerCase());
    expect(keys).toContain("content-security-policy-report-only");
    expect(keys).not.toContain("content-security-policy");
  });

  it("allows the origins the site depends on, and locks down the rest", async () => {
    const csp = cspOf(await configHeaders());
    expect(csp.get("default-src")).toEqual(["'self'"]);
    expect(csp.get("frame-ancestors")).toEqual(["'self'"]);
    expect(csp.get("base-uri")).toEqual(["'self'"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("form-action")).toEqual([
      "'self'",
      "https://www.payfast.co.za",
      "https://sandbox.payfast.co.za",
    ]);
    expect(csp.get("script-src")).toEqual(
      expect.arrayContaining([
        "https://*.googletagmanager.com",
        "https://connect.facebook.net",
        "https://*.klaviyo.com",
      ]),
    );
    expect(csp.get("script-src")).not.toContain("'unsafe-eval'");
    const supabase = "https://qkgakhluqruqoifknprg.supabase.co";
    expect(csp.get("connect-src")).toContain(supabase);
    expect(csp.get("img-src")).toEqual(
      expect.arrayContaining(["data:", "blob:", supabase, "https://images.unsplash.com"]),
    );
  });

  it("stops advertising x-powered-by", () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  it("relaxes only what `next dev` needs", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.resetModules();
    const { default: devConfig } = await import("../next.config");
    const headers = (await devConfig.headers!())[0].headers;
    expect(headers.map((h) => h.key)).not.toContain("Strict-Transport-Security");
    expect(cspOf(headers).get("script-src")).toContain("'unsafe-eval'");
  });
});

describe("public/_headers", () => {
  it("mirrors the next.config headers exactly under /*", async () => {
    const all = fileRules.filter((r) => r.pattern === "/*");
    expect(all).toHaveLength(1);
    expect(all[0].headers).toEqual(await configHeaders());
  });

  it("never sets Cache-Control in the catch-all rule", () => {
    const all = fileRules.find((r) => r.pattern === "/*")!;
    expect(all.headers.map((h) => h.key.toLowerCase())).not.toContain("cache-control");
  });

  it("keeps the existing cache rules intact", () => {
    const cache = (pattern: string) =>
      fileRules.find((r) => r.pattern === pattern)?.headers;
    expect(cache("/_next/static/*")).toEqual([
      { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
    ]);
    expect(cache("/_next/static/media/*")).toEqual([
      { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
    ]);
    expect(cache("/videos/*")).toEqual([
      { key: "Cache-Control", value: "public, max-age=2592000" },
    ]);
    expect(cache("/*.svg")).toEqual([
      { key: "Cache-Control", value: "public, max-age=2592000" },
    ]);
  });

  it("stays inside Cloudflare's limits (100 rules, 2,000 characters a header)", () => {
    expect(fileRules.length).toBeLessThanOrEqual(100);
    for (const line of headersFile.split(/\r?\n/)) {
      expect(line.length).toBeLessThanOrEqual(2000);
    }
  });
});
