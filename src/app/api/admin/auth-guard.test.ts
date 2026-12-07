/**
 * Every /api/admin route, swept. A request without valid credentials must get
 * the shared failure response from every handler (401, or 429 once the
 * limiter says so) before any database work happens.
 *
 * This is the test that fails if a route ever checks an unresolved Promise
 * (say isAuthorized() became async: `!promise` is false, so the handler would
 * run on and reach the database), or answers with a 401 of its own that skips
 * the rate limit. Routes are found on disk, so a new one is covered the day it
 * lands.
 */

import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  // The RL_ADMIN_AUTH verdict; null = not running on Workers (limiter absent).
  limited: null as null | boolean,
  dbCalls: 0,
}));

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (H.limited === null) throw new Error("not running on Workers");
    return { env: { RL_ADMIN_AUTH: { limit: async () => ({ success: !H.limited }) } } };
  },
}));

// Reaching the database is counted and fails loudly: no handler may get here
// without valid credentials.
vi.mock("@/lib/supabase-server", () => ({
  createServerSupabase: () => {
    H.dbCalls++;
    throw new Error("database reached");
  },
}));

import { ADMIN_SESSION_COOKIE, sessionTokenFor } from "@/lib/admin-auth";

const KEY = "test-admin-key-0123456789";
const SITE = "https://charmistry.co.za";
const SESSION_ID = "00000000-0000-4000-8000-000000000000";
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof METHODS)[number];
type Handler = (
  request: Request,
  context: { params: Promise<Record<string, string>> },
) => Promise<Response>;

const ROOT = path.dirname(fileURLToPath(import.meta.url));

function findRoutes(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return findRoutes(full);
    return name === "route.ts" ? [full] : [];
  });
}

const ROUTE_FILES = findRoutes(ROOT)
  .map((file) => path.relative(ROOT, file).split(path.sep).join("/"))
  .sort();

/** The one handler meant to work without credentials: signing out. */
const NO_AUTH = new Set(["session/route.ts DELETE"]);
/**
 * Signing in takes the key in its body, not a header or cookie, and answers a
 * cross-site request with 403: it is in the rejection sweeps below, and its
 * success paths are tested in session/route.test.ts.
 */
const KEY_IN_BODY = new Set(["session/route.ts POST"]);

interface Case {
  name: string;
  file: string;
  method: Method;
  handler: Handler;
}

const ALL: Case[] = [];
for (const file of ROUTE_FILES) {
  // Resolved at run time: the route list comes from the file system above.
  const mod = (await import(/* @vite-ignore */ `./${file}`)) as Partial<Record<Method, Handler>>;
  for (const method of METHODS) {
    const handler = mod[method];
    if (typeof handler === "function") ALL.push({ name: `${method} ${file}`, file, method, handler });
  }
}
const GUARDED = ALL.filter((c) => !NO_AUTH.has(`${c.file} ${c.method}`));
const HEADER_OR_COOKIE = GUARDED.filter((c) => !KEY_IN_BODY.has(`${c.file} ${c.method}`));
const WRITES = HEADER_OR_COOKIE.filter((c) => c.method !== "GET" && c.method !== "HEAD");

function request(c: Case, headers: Record<string, string> = {}): Request {
  const route = c.file.replace(/\/?route\.ts$/, "").replace("[sessionId]", SESSION_ID);
  const hasBody = c.method !== "GET" && c.method !== "HEAD";
  return new Request(`${SITE}/api/admin/${route}`, {
    method: c.method,
    headers: {
      "cf-connecting-ip": "203.0.113.7",
      ...(hasBody ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: hasBody ? "{}" : undefined,
  });
}

/** The handler's response, or "reached" when it got far enough to touch the (fake) database and throw. */
async function call(c: Case, headers: Record<string, string> = {}): Promise<Response | "reached"> {
  try {
    return await c.handler(request(c, headers), {
      params: Promise.resolve({ sessionId: SESSION_ID }),
    });
  } catch (err) {
    if (err instanceof Error && err.message === "database reached") return "reached";
    throw err;
  }
}

async function expectRejected(c: Case, headers: Record<string, string>, status: 401 | 429) {
  const res = await call(c, headers);
  expect(res, `${c.name} got past auth`).not.toBe("reached");
  const response = res as Response;
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error: status === 401 ? "unauthorized" : "rate_limited" });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(H.dbCalls).toBe(0);
}

async function expectAdmitted(c: Case, headers: Record<string, string>) {
  const res = await call(c, headers);
  if (res !== "reached") expect([401, 429]).not.toContain(res.status);
}

const session = `${ADMIN_SESSION_COOKIE}=${sessionTokenFor(KEY)}`;

beforeEach(() => {
  vi.stubEnv("ADMIN_FULFILMENT_KEY", KEY);
  // Nothing past auth may reach a real service from a test.
  vi.stubEnv("KLAVIYO_API_KEY", "");
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubEnv("META_CAPI_ACCESS_TOKEN", "");
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("network disabled in tests");
  }));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  H.limited = null;
  H.dbCalls = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("admin route discovery", () => {
  it("finds every admin route and handler", () => {
    expect(ROUTE_FILES).toEqual(
      expect.arrayContaining([
        "analytics/integrations/route.ts",
        "analytics/journeys/[sessionId]/route.ts",
        "analytics/journeys/route.ts",
        "analytics/overview/route.ts",
        "categories/route.ts",
        "fulfil/route.ts",
        "products/images/route.ts",
        "products/route.ts",
        "session/route.ts",
        "shipping/route.ts",
      ]),
    );
    // 20 guarded handlers today, 10 of them writes (sign-in aside).
    expect(GUARDED.length).toBeGreaterThanOrEqual(20);
    expect(WRITES.length).toBeGreaterThanOrEqual(10);
  });
});

describe.each(GUARDED)("$name", (c) => {
  it("rejects a request with no credentials, before any database work", async () => {
    await expectRejected(c, {}, 401);
  });

  it("rejects a wrong key, a tampered session and the key used as a cookie", async () => {
    await expectRejected(c, { "x-admin-key": "wrong" }, 401);
    await expectRejected(c, { cookie: `${ADMIN_SESSION_COOKIE}=${"0".repeat(64)}` }, 401);
    await expectRejected(c, { cookie: `${ADMIN_SESSION_COOKIE}=${KEY}` }, 401);
  });

  it("fails closed while ADMIN_FULFILMENT_KEY is unset", async () => {
    vi.stubEnv("ADMIN_FULFILMENT_KEY", "");
    await expectRejected(c, { "x-admin-key": KEY, cookie: session }, 401);
  });

  it("answers 429 once the client is over the failure limit", async () => {
    H.limited = true;
    await expectRejected(c, {}, 429);
  });
});

describe.each(HEADER_OR_COOKIE)("$name", (c) => {
  it("lets a valid session through, even for a client over the limit", async () => {
    H.limited = true;
    await expectAdmitted(c, { cookie: session, origin: SITE });
  });

  it("still accepts the x-admin-key header", async () => {
    await expectAdmitted(c, { "x-admin-key": KEY });
  });
});

describe.each(WRITES)("$name", (c) => {
  it("refuses a valid session sent from another origin", async () => {
    await expectRejected(c, { cookie: session, origin: "https://evil.example" }, 401);
    await expectRejected(c, { cookie: session, origin: "https://shop.charmistry.co.za" }, 401);
  });
});
