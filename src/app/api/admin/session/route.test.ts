/**
 * Route-level tests for /api/admin/session: trading the key for the session
 * cookie, renewing and clearing it, the cross-site refusal, and the rate limit
 * that applies to failed attempts only.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  // The RL_ADMIN_AUTH verdict; null = not running on Workers (limiter absent).
  limited: null as null | boolean,
  limitCalls: 0,
}));

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (H.limited === null) throw new Error("not running on Workers");
    return {
      env: {
        RL_ADMIN_AUTH: {
          limit: async () => {
            H.limitCalls++;
            return { success: !H.limited };
          },
        },
      },
    };
  },
}));

import { ADMIN_SESSION_COOKIE, isAuthorized, sessionTokenFor } from "@/lib/admin-auth";
import { DELETE, GET, POST } from "./route";

const KEY = "test-admin-key-0123456789";
const SITE = "https://charmistry.co.za";
const URL_PATH = "/api/admin/session";

function post(body: unknown, opts: { base?: string; headers?: Record<string, string>; raw?: string } = {}) {
  return new Request(`${opts.base ?? SITE}${URL_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", ...opts.headers },
    body: opts.raw ?? JSON.stringify(body),
  });
}

function get(headers: Record<string, string> = {}) {
  return new Request(`${SITE}${URL_PATH}`, { headers: { "cf-connecting-ip": "203.0.113.7", ...headers } });
}

function del(headers: Record<string, string> = {}) {
  return new Request(`${SITE}${URL_PATH}`, { method: "DELETE", headers });
}

const session = (key = KEY) => `${ADMIN_SESSION_COOKIE}=${sessionTokenFor(key)}`;

/** The cookie name=value pair from a Set-Cookie header, ready to send back. */
function cookiePair(res: Response): string {
  const header = res.headers.get("set-cookie");
  if (!header) throw new Error("no Set-Cookie");
  return header.split(";")[0];
}

beforeEach(() => {
  vi.stubEnv("ADMIN_FULFILMENT_KEY", KEY);
  H.limited = null;
  H.limitCalls = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/admin/session", () => {
  it("sets the session cookie for the right key", async () => {
    const res = await POST(post({ key: KEY }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store");

    const setCookie = res.headers.get("set-cookie") ?? "";
    const parts = setCookie.split("; ");
    expect(parts[0]).toBe(`${ADMIN_SESSION_COOKIE}=${sessionTokenFor(KEY)}`);
    expect(parts).toEqual(
      expect.arrayContaining(["HttpOnly", "SameSite=Strict", "Path=/api/admin", "Max-Age=15552000", "Secure"]),
    );
    expect(setCookie).not.toContain(KEY);
  });

  it("omits Secure over plain http, so http keeps working until HTTPS is forced", async () => {
    const plain = await POST(post({ key: KEY }, { base: "http://charmistry.co.za" }));
    expect(plain.status).toBe(200);
    expect(plain.headers.get("set-cookie")).not.toMatch(/;\s*Secure/);

    const proxied = await POST(
      post({ key: KEY }, { base: "http://localhost:3000", headers: { "x-forwarded-proto": "https" } }),
    );
    expect(proxied.headers.get("set-cookie")).toMatch(/;\s*Secure/);
  });

  it("issues a cookie that authorizes the admin APIs", async () => {
    const cookie = cookiePair(await POST(post({ key: KEY })));
    const read = new Request(`${SITE}/api/admin/products`, { headers: { cookie } });
    expect(isAuthorized(read)).toBe(true);
    expect((await GET(get({ cookie }))).status).toBe(200);
  });

  it("rejects a wrong key with a 401 and no cookie", async () => {
    const res = await POST(post({ key: "wrong" }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("treats a missing, empty, non-string or unparseable key as a wrong key", async () => {
    for (const request of [
      post({}),
      post({ key: "" }),
      post({ key: 123 }),
      post({ key: [KEY] }),
      post(null),
      post(undefined, { raw: "not json" }),
      post(undefined, { raw: "" }),
    ]) {
      const res = await POST(request);
      expect(res.status).toBe(401);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("fails closed while ADMIN_FULFILMENT_KEY is unset", async () => {
    vi.stubEnv("ADMIN_FULFILMENT_KEY", "");
    expect((await POST(post({ key: KEY }))).status).toBe(401);
    expect((await POST(post({ key: "" }))).status).toBe(401);
  });

  it("refuses a request a browser marks as cross-site, without counting it", async () => {
    H.limited = false;
    const res = await POST(post({ key: KEY }, { headers: { origin: "https://evil.example" } }));
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(H.limitCalls).toBe(0);
  });

  it("accepts a same-origin request", async () => {
    expect((await POST(post({ key: KEY }, { headers: { origin: SITE } }))).status).toBe(200);
  });
});

describe("rate limit", () => {
  it("returns 429 for a wrong key once the client is over the limit", async () => {
    H.limited = true;
    const res = await POST(post({ key: "wrong" }));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("never limits the right key, even for a client over the limit", async () => {
    H.limited = true;
    const res = await POST(post({ key: KEY }));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain(sessionTokenFor(KEY));
    expect(H.limitCalls).toBe(0);
  });

  it("never limits a valid session, even for a client over the limit", async () => {
    H.limited = true;
    expect((await GET(get({ cookie: session() }))).status).toBe(200);
    expect(H.limitCalls).toBe(0);
  });

  it("counts only failures", async () => {
    H.limited = false;
    await POST(post({ key: KEY }));
    await GET(get({ cookie: session() }));
    expect(H.limitCalls).toBe(0);
    await POST(post({ key: "wrong" }));
    await GET(get());
    expect(H.limitCalls).toBe(2);
  });

  it("is a plain 401 when the limiter isn't there (local dev)", async () => {
    H.limited = null;
    expect((await POST(post({ key: "wrong" }))).status).toBe(401);
  });
});

describe("GET /api/admin/session", () => {
  it("confirms a valid session and renews it for another 180 days", async () => {
    const res = await GET(get({ cookie: session() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie.split("; ")[0]).toBe(session());
    expect(setCookie).toContain("Max-Age=15552000");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("accepts the x-admin-key header too", async () => {
    expect((await GET(get({ "x-admin-key": KEY }))).status).toBe(200);
  });

  it("rejects no cookie, a tampered cookie, or one from before a key rotation", async () => {
    expect((await GET(get())).status).toBe(401);
    expect((await GET(get({ cookie: `${ADMIN_SESSION_COOKIE}=${"0".repeat(64)}` }))).status).toBe(401);
    expect((await GET(get({ cookie: `${ADMIN_SESSION_COOKIE}=${KEY}` }))).status).toBe(401);

    const old = session();
    vi.stubEnv("ADMIN_FULFILMENT_KEY", "rotated-key-9876543210");
    const res = await GET(get({ cookie: old }));
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("fails closed while ADMIN_FULFILMENT_KEY is unset", async () => {
    const cookie = session();
    vi.stubEnv("ADMIN_FULFILMENT_KEY", "");
    expect((await GET(get({ cookie }))).status).toBe(401);
  });
});

describe("DELETE /api/admin/session", () => {
  it("clears the cookie", async () => {
    const res = await DELETE(del({ origin: SITE }));
    expect(res.status).toBe(200);
    const parts = (res.headers.get("set-cookie") ?? "").split("; ");
    expect(parts[0]).toBe(`${ADMIN_SESSION_COOKIE}=`);
    expect(parts).toEqual(expect.arrayContaining(["Max-Age=0", "Path=/api/admin", "HttpOnly"]));
  });

  it("works without any session or Origin", async () => {
    expect((await DELETE(del())).status).toBe(200);
  });

  it("refuses a cross-site request", async () => {
    const res = await DELETE(del({ origin: "https://evil.example" }));
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});
