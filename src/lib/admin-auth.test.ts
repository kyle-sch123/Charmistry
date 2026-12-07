/**
 * Unit tests for the admin auth helpers: the header and session-cookie paths
 * of isAuthorized(), the cookie's derivation and attributes, the Origin rule
 * for cookie-authenticated writes, and the rate-limited failure response.
 */

import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  // null = not running on Workers (getCloudflareContext throws), as in local dev.
  env: null as null | Record<string, unknown>,
  limitCalls: [] as string[],
}));

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (!H.env) throw new Error("not running on Workers");
    return { env: H.env };
  },
}));

import {
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSION_MAX_AGE,
  adminUnauthorizedResponse,
  clearedSessionCookie,
  isAdminKey,
  isAuthorized,
  isSameOriginRequest,
  sessionCookieFor,
  sessionTokenFor,
} from "./admin-auth";

const KEY = "test-admin-key-0123456789";
const SITE = "https://charmistry.co.za";

function req(
  init: {
    method?: string;
    path?: string;
    base?: string;
    key?: string;
    cookie?: string;
    headers?: Record<string, string>;
  } = {},
): Request {
  const headers = new Headers(init.headers);
  if (init.key !== undefined) headers.set("x-admin-key", init.key);
  if (init.cookie !== undefined) headers.set("cookie", init.cookie);
  return new Request(`${init.base ?? SITE}${init.path ?? "/api/admin/products"}`, {
    method: init.method ?? "GET",
    headers,
  });
}

const session = (key = KEY) => `${ADMIN_SESSION_COOKIE}=${sessionTokenFor(key)}`;

function limiter(success: boolean | "throws") {
  return {
    limit: async ({ key }: { key: string }) => {
      H.limitCalls.push(key);
      if (success === "throws") throw new Error("binding down");
      return { success };
    },
  };
}

beforeEach(() => {
  vi.stubEnv("ADMIN_FULFILMENT_KEY", KEY);
  H.env = null;
  H.limitCalls = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("isAuthorized stays synchronous", () => {
  it("is typed to return a plain boolean", () => {
    expectTypeOf(isAuthorized).returns.toEqualTypeOf<boolean>();
  });

  it("returns a boolean, never a Promise, on every path", () => {
    const requests = [
      req(),
      req({ key: KEY }),
      req({ key: "wrong" }),
      req({ cookie: session() }),
      req({ method: "POST", cookie: session(), headers: { origin: "https://evil.example" } }),
    ];
    for (const r of requests) {
      const result: unknown = isAuthorized(r);
      expect(typeof result).toBe("boolean");
      expect(result).not.toBeInstanceOf(Promise);
    }
  });
});

describe("x-admin-key header", () => {
  it("accepts the key", () => {
    expect(isAuthorized(req({ key: KEY }))).toBe(true);
    expect(isAuthorized(req({ method: "POST", key: KEY }))).toBe(true);
  });

  it("accepts the key on a write even from another origin (a page can't send this header cross-site)", () => {
    expect(
      isAuthorized(req({ method: "POST", key: KEY, headers: { origin: "https://evil.example" } })),
    ).toBe(true);
  });

  it("rejects a wrong, empty or missing key", () => {
    expect(isAuthorized(req({ key: "wrong" }))).toBe(false);
    expect(isAuthorized(req({ key: `${KEY}x` }))).toBe(false);
    expect(isAuthorized(req({ key: "" }))).toBe(false);
    expect(isAuthorized(req())).toBe(false);
  });

  it("fails closed while ADMIN_FULFILMENT_KEY is unset or empty", () => {
    vi.stubEnv("ADMIN_FULFILMENT_KEY", "");
    expect(isAuthorized(req({ key: "" }))).toBe(false);
    expect(isAuthorized(req({ key: KEY }))).toBe(false);
    expect(isAuthorized(req({ cookie: session() }))).toBe(false);
    expect(isAuthorized(req({ cookie: `${ADMIN_SESSION_COOKIE}=${sessionTokenFor("")}` }))).toBe(false);
  });
});

describe("session cookie", () => {
  it("authorizes reads", () => {
    expect(isAuthorized(req({ cookie: session() }))).toBe(true);
    expect(isAuthorized(req({ method: "HEAD", cookie: session() }))).toBe(true);
  });

  it("is found among other cookies", () => {
    expect(isAuthorized(req({ cookie: `sb-auth=abc; ${session()}; theme=dark` }))).toBe(true);
  });

  it("rejects a tampered token", () => {
    const token = sessionTokenFor(KEY);
    const flipped = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
    expect(isAuthorized(req({ cookie: `${ADMIN_SESSION_COOKIE}=${flipped}` }))).toBe(false);
    expect(isAuthorized(req({ cookie: `${ADMIN_SESSION_COOKIE}=${token}x` }))).toBe(false);
    expect(isAuthorized(req({ cookie: `${ADMIN_SESSION_COOKIE}=` }))).toBe(false);
  });

  it("rejects a cookie made with an old key once the key is rotated", () => {
    const old = session();
    expect(isAuthorized(req({ cookie: old }))).toBe(true);
    vi.stubEnv("ADMIN_FULFILMENT_KEY", "rotated-key-9876543210");
    expect(isAuthorized(req({ cookie: old }))).toBe(false);
    expect(isAuthorized(req({ cookie: session("rotated-key-9876543210") }))).toBe(true);
  });

  it("never accepts the key itself as the cookie value", () => {
    expect(isAuthorized(req({ cookie: `${ADMIN_SESSION_COOKIE}=${KEY}` }))).toBe(false);
  });

  it("ignores the token under another cookie name", () => {
    expect(isAuthorized(req({ cookie: `other=${sessionTokenFor(KEY)}` }))).toBe(false);
  });

  it("can't be shadowed by a stray cookie of the same name listed first", () => {
    const stray = `${ADMIN_SESSION_COOKIE}=not-a-real-token`;
    expect(isAuthorized(req({ cookie: `${stray}; ${session()}` }))).toBe(true);
  });

  it("is enough on its own even when a stale x-admin-key header is also sent", () => {
    expect(isAuthorized(req({ key: "stale", cookie: session() }))).toBe(true);
  });
});

describe("Origin rule for cookie-authenticated writes", () => {
  const write = (method: string, headers: Record<string, string>) =>
    req({ method, cookie: session(), headers });

  it("allows a same-origin write", () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      expect(isAuthorized(write(method, { origin: SITE }))).toBe(true);
    }
  });

  it("allows a write with no Origin at all (curl, server-side scripts)", () => {
    expect(isAuthorized(write("POST", {}))).toBe(true);
  });

  it("rejects a write from another origin", () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      expect(isAuthorized(write(method, { origin: "https://evil.example" }))).toBe(false);
    }
  });

  it("rejects a sibling subdomain, which SameSite alone would let through", () => {
    expect(isAuthorized(write("POST", { origin: "https://shop.charmistry.co.za" }))).toBe(false);
    expect(
      isAuthorized(
        write("POST", { origin: "https://shop.charmistry.co.za", "sec-fetch-site": "same-site" }),
      ),
    ).toBe(false);
  });

  it("rejects the same host on another port", () => {
    expect(isAuthorized(write("POST", { origin: "https://charmistry.co.za:8443" }))).toBe(false);
  });

  it("rejects an opaque or garbage Origin unless the browser marks the request same-origin", () => {
    expect(isAuthorized(write("POST", { origin: "null" }))).toBe(false);
    expect(isAuthorized(write("POST", { origin: "not a url" }))).toBe(false);
    expect(isAuthorized(write("POST", { origin: "null", "sec-fetch-site": "cross-site" }))).toBe(false);
    // What a same-origin fetch sends under Referrer-Policy: no-referrer.
    expect(isAuthorized(write("POST", { origin: "null", "sec-fetch-site": "same-origin" }))).toBe(true);
  });

  it("does not apply to reads", () => {
    expect(isAuthorized(req({ cookie: session(), headers: { origin: "https://evil.example" } }))).toBe(true);
  });

  it("matches the Host header or a proxy's x-forwarded-host as well as the URL", () => {
    // Local dev: the request URL says localhost, the browser was on the tunnel host.
    const viaTunnel = (headers: Record<string, string>) =>
      req({ base: "http://localhost:3000", method: "POST", cookie: session(), headers });
    expect(isAuthorized(viaTunnel({ origin: "http://localhost:3000" }))).toBe(true);
    expect(
      isAuthorized(viaTunnel({ origin: "https://abc.trycloudflare.com", "x-forwarded-host": "abc.trycloudflare.com" })),
    ).toBe(true);
    expect(isAuthorized(viaTunnel({ origin: "https://abc.trycloudflare.com" }))).toBe(false);
  });

  it("isSameOriginRequest is the same rule on its own", () => {
    expect(isSameOriginRequest(req({ method: "POST" }))).toBe(true);
    expect(isSameOriginRequest(req({ method: "POST", headers: { origin: SITE } }))).toBe(true);
    expect(isSameOriginRequest(req({ method: "POST", headers: { origin: "https://evil.example" } }))).toBe(false);
  });
});

describe("isAdminKey", () => {
  it("is true only for the exact key", () => {
    expect(isAdminKey(KEY)).toBe(true);
    expect(isAdminKey(`${KEY} `)).toBe(false);
    expect(isAdminKey("")).toBe(false);
    expect(isAdminKey(null)).toBe(false);
    expect(isAdminKey(42)).toBe(false);
    expect(isAdminKey({ key: KEY })).toBe(false);
  });

  it("is false for everything while the key is unset", () => {
    vi.stubEnv("ADMIN_FULFILMENT_KEY", "");
    expect(isAdminKey("")).toBe(false);
    expect(isAdminKey(KEY)).toBe(false);
  });
});

describe("session token and cookie", () => {
  it("derives a fixed-length token that is not the key and changes with it", () => {
    const token = sessionTokenFor(KEY);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).toBe(sessionTokenFor(KEY));
    expect(token).not.toContain(KEY);
    expect(sessionTokenFor(`${KEY}2`)).not.toBe(token);
  });

  it("sets HttpOnly, SameSite=Strict, the admin API path and 180 days", () => {
    const cookie = sessionCookieFor(req(), KEY);
    const parts = cookie.split("; ");
    expect(parts[0]).toBe(`${ADMIN_SESSION_COOKIE}=${sessionTokenFor(KEY)}`);
    expect(parts).toContain("HttpOnly");
    expect(parts).toContain("SameSite=Strict");
    expect(parts).toContain("Path=/api/admin");
    expect(parts).toContain(`Max-Age=${180 * 24 * 60 * 60}`);
    expect(ADMIN_SESSION_MAX_AGE).toBe(15_552_000);
    expect(cookie).not.toContain(KEY);
  });

  it("adds Secure only when the request is known to be HTTPS", () => {
    const secure = (r: Request) => sessionCookieFor(r, KEY).split("; ").includes("Secure");
    expect(secure(req({ base: "https://charmistry.co.za" }))).toBe(true);
    expect(secure(req({ base: "http://charmistry.co.za" }))).toBe(false);
    expect(secure(req({ base: "http://localhost:3000" }))).toBe(false);
    expect(secure(req({ base: "http://localhost:3000", headers: { "x-forwarded-proto": "https" } }))).toBe(true);
    expect(secure(req({ base: "http://localhost:3000", headers: { "x-forwarded-proto": "https,http" } }))).toBe(true);
    expect(secure(req({ base: "http://charmistry.co.za", headers: { "x-forwarded-proto": "http" } }))).toBe(false);
  });

  it("trusts the proxy's scheme over a URL that claims https (OpenNext's request shim)", () => {
    const secure = (r: Request) => sessionCookieFor(r, KEY).split("; ").includes("Secure");
    // A plain-http visit as Next sees it behind OpenNext: https URL, https filled in.
    expect(
      secure(req({ headers: { "cf-visitor": '{"scheme":"http"}', "x-forwarded-proto": "https" } })),
    ).toBe(false);
    expect(secure(req({ headers: { "x-forwarded-proto": "http" } }))).toBe(false);
    expect(secure(req({ base: "http://charmistry.co.za", headers: { "cf-visitor": '{"scheme":"https"}' } }))).toBe(true);
    // A malformed cf-visitor is ignored.
    expect(secure(req({ headers: { "cf-visitor": "{not json" } }))).toBe(true);
    expect(secure(req({ base: "http://charmistry.co.za", headers: { "cf-visitor": "{}" } }))).toBe(false);
  });

  it("clears with an empty value, Max-Age=0 and the same path", () => {
    const parts = clearedSessionCookie(req()).split("; ");
    expect(parts[0]).toBe(`${ADMIN_SESSION_COOKIE}=`);
    expect(parts).toContain("Max-Age=0");
    expect(parts).toContain("Path=/api/admin");
    expect(parts).toContain("HttpOnly");
    expect(parts).toContain("SameSite=Strict");
  });
});

describe("adminUnauthorizedResponse", () => {
  const fromIp = (ip = "203.0.113.7") => req({ headers: { "cf-connecting-ip": ip } });

  it("is the usual 401 outside Workers (the limiter fails open)", async () => {
    const res = await adminUnauthorizedResponse(fromIp());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("is a 401 while the client is under the limit", async () => {
    H.env = { RL_ADMIN_AUTH: limiter(true) };
    const res = await adminUnauthorizedResponse(fromIp());
    expect(res.status).toBe(401);
    expect(H.limitCalls).toEqual(["203.0.113.7"]);
  });

  it("is a no-store 429 once the client is over the limit", async () => {
    H.env = { RL_ADMIN_AUTH: limiter(false) };
    const res = await adminUnauthorizedResponse(fromIp());
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("stays a 401 when the binding errors or there is no client IP", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    H.env = { RL_ADMIN_AUTH: limiter("throws") };
    expect((await adminUnauthorizedResponse(fromIp())).status).toBe(401);
    H.env = { RL_ADMIN_AUTH: limiter(false) };
    expect((await adminUnauthorizedResponse(req())).status).toBe(401);
  });

  it("only consults the RL_ADMIN_AUTH limit", async () => {
    H.env = { RL_CHECKOUT: limiter(false) };
    expect((await adminUnauthorizedResponse(fromIp())).status).toBe(401);
    expect(H.limitCalls).toEqual([]);
  });
});
