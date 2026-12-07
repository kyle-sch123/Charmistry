/**
 * The third-party tags (GA, Meta Pixel, Klaviyo) are absent from the
 * server-rendered HTML of every admin page and present everywhere else,
 * including /checkout and /account, where marketing depends on them.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({ pathname: "/" as string | null }));
vi.mock("next/navigation", () => ({ usePathname: () => H.pathname }));

type Module = typeof import("./ThirdPartyTrackers");
let ThirdPartyTrackers: Module["default"];
let isAdminPath: Module["isAdminPath"];

beforeAll(async () => {
  // The tag ids are read when their modules load, so set them first.
  vi.stubEnv("NEXT_PUBLIC_GA_ID", "G-TEST123");
  vi.stubEnv("NEXT_PUBLIC_FB_PIXEL_ID", "1234567890");
  vi.stubEnv("NEXT_PUBLIC_KLAVIYO_COMPANY_ID", "TeSt12");
  ({ default: ThirdPartyTrackers, isAdminPath } = await import("./ThirdPartyTrackers"));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

function htmlAt(pathname: string | null): string {
  H.pathname = pathname;
  return renderToString(<ThirdPartyTrackers />);
}

const ADMIN = [
  "/admin",
  "/admin/fulfil",
  "/admin/catalogue",
  "/admin/analytics",
  "/admin/analytics/journeys",
  "/admin/analytics/journeys/0f8c2b1e-0000-4000-8000-000000000000",
  "/admin/analytics/links",
];
const STOREFRONT = [
  "/",
  "/shop",
  "/products/gold-charm",
  "/checkout",
  "/checkout/success",
  "/account",
  "/account/orders",
  "/login",
  "/privacy",
  "/administrator",
  "/admins",
  "/blog/admin",
];

describe("ThirdPartyTrackers", () => {
  it.each(ADMIN)("renders nothing at all on %s", (pathname) => {
    expect(htmlAt(pathname)).toBe("");
  });

  it.each(STOREFRONT)("renders all three tags on %s", (pathname) => {
    const html = htmlAt(pathname);
    expect(html).toContain('id="ga-init"');
    expect(html).toContain("G-TEST123");
    expect(html).toContain('id="fb-pixel"');
    expect(html).toContain("1234567890");
    expect(html).toContain('id="klaviyo-init"');
  });

  it("keeps the tags when the pathname isn't known", () => {
    expect(htmlAt(null)).toContain('id="ga-init"');
  });

  it("uses the middleware's own admin test", () => {
    expect(isAdminPath("/admin")).toBe(true);
    expect(isAdminPath("/admin/")).toBe(true);
    expect(isAdminPath("/admin/fulfil")).toBe(true);
    expect(isAdminPath("/administrator")).toBe(false);
    expect(isAdminPath("/")).toBe(false);
    expect(isAdminPath(null)).toBe(false);
    const middleware = readFileSync(path.join(SRC, "middleware.ts"), "utf8");
    expect(middleware).toContain('pathname === "/admin" || pathname.startsWith("/admin/")');
  });
});

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return filesUnder(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

describe("where the tags are mounted", () => {
  it("the root layout mounts them only through ThirdPartyTrackers", () => {
    const layout = readFileSync(path.join(SRC, "app/layout.tsx"), "utf8");
    expect(layout).toContain("<ThirdPartyTrackers />");
    expect(layout).not.toMatch(/<(GoogleAnalytics|MetaPixel|Klaviyo)\b/);
  });

  it("no page or layout under src/app mounts a tag directly", () => {
    const offenders = filesUnder(path.join(SRC, "app")).filter((file) =>
      /<(GoogleAnalytics|MetaPixel|Klaviyo)\b/.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
