/**
 * The admin session helpers every admin tool signs in with: trading the key
 * for the session cookie, moving a key the old client left in localStorage,
 * the header fallback, and the guarantee that the key itself is never written
 * to storage again.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAFF_KEY } from "@/lib/analytics/types";
import {
  KEY_STORAGE,
  SESSION_MARKER,
  forgetSession,
  isLegacyKey,
  migrateLegacyKey,
  openAdminSession,
  readStoredCredential,
  rememberSession,
  renewAdminSession,
  withAdminAuth,
} from "./shared";

const KEY = "owner-admin-key-0123456789";

class MemoryStorage {
  map = new Map<string, string>();
  writes: string[] = [];
  blocked = false;
  getItem(k: string) {
    if (this.blocked) throw new Error("SecurityError");
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    if (this.blocked) throw new Error("SecurityError");
    this.writes.push(v);
    this.map.set(k, v);
  }
  removeItem(k: string) {
    if (this.blocked) throw new Error("SecurityError");
    this.map.delete(k);
  }
}

type Reply = number | Error | (() => number);
let storage: MemoryStorage;
let replies: Reply[];
let fetchMock: ReturnType<typeof vi.fn>;

/** Queue the responses the next fetch calls get, in order: a status, an Error to reject with, or a function run at call time. */
function reply(...next: Reply[]) {
  replies.push(...next);
}

function calls(): { url: string; init: RequestInit | undefined }[] {
  return fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init: init as RequestInit | undefined }));
}

beforeEach(() => {
  storage = new MemoryStorage();
  replies = [];
  fetchMock = vi.fn(async () => {
    const next = replies.shift();
    if (next === undefined) throw new Error("unexpected fetch");
    if (next instanceof Error) throw next;
    const status = typeof next === "function" ? next() : next;
    return new Response(null, { status });
  });
  vi.stubGlobal("window", { localStorage: storage });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  // Whatever happened, the key itself was never written to storage.
  expect(storage.writes).not.toContain(KEY);
  vi.unstubAllGlobals();
});

describe("openAdminSession", () => {
  it("POSTs the key, then confirms the browser sends the cookie back", async () => {
    reply(200, 200);
    expect(await openAdminSession(KEY)).toBe("ok");

    const [post, check] = calls();
    expect(post.url).toBe("/api/admin/session");
    expect(post.init?.method).toBe("POST");
    expect(new Headers(post.init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(post.init?.body))).toEqual({ key: KEY });
    expect(check.url).toBe("/api/admin/session");
    expect(check.init?.method ?? "GET").toBe("GET");
    // Cookies must be allowed to flow both ways.
    for (const c of calls()) expect(c.init?.credentials).not.toBe("omit");
  });

  it("reports a wrong key without a second request", async () => {
    reply(401);
    expect(await openAdminSession(KEY)).toBe("rejected");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports too many attempts", async () => {
    reply(429);
    expect(await openAdminSession(KEY)).toBe("rate_limited");
  });

  it("is unavailable on a server or network error", async () => {
    for (const failure of [500, 503, 403, 404, new TypeError("Failed to fetch")]) {
      reply(failure);
      expect(await openAdminSession(KEY)).toBe("unavailable");
    }
  });

  it("is unavailable when the browser didn't keep the cookie", async () => {
    reply(200, 401);
    expect(await openAdminSession(KEY)).toBe("unavailable");
    reply(200, new TypeError("Failed to fetch"));
    expect(await openAdminSession(KEY)).toBe("unavailable");
  });

  it("never touches storage", async () => {
    reply(200, 200);
    await openAdminSession(KEY);
    expect(storage.map.size).toBe(0);
  });
});

describe("migrateLegacyKey", () => {
  beforeEach(() => {
    storage.map.set(KEY_STORAGE, KEY); // what the old client left behind
  });

  it("replaces the stored key with the session marker once the cookie is confirmed", async () => {
    reply(200, 200);
    expect(await migrateLegacyKey(KEY)).toBe("ok");
    expect(storage.map.get(KEY_STORAGE)).toBe(SESSION_MARKER);
  });

  it("removes a rejected key, as a 401 always did", async () => {
    reply(401);
    expect(await migrateLegacyKey(KEY)).toBe("rejected");
    expect(storage.map.has(KEY_STORAGE)).toBe(false);
  });

  it("leaves the key in place on any other failure, so the next visit tries again", async () => {
    for (const failure of [429, 500, new TypeError("Failed to fetch")]) {
      reply(failure);
      await migrateLegacyKey(KEY);
      expect(storage.map.get(KEY_STORAGE)).toBe(KEY);
    }
    reply(200, 401); // cookie not kept
    expect(await migrateLegacyKey(KEY)).toBe("unavailable");
    expect(storage.map.get(KEY_STORAGE)).toBe(KEY);
  });

  it("doesn't overwrite storage that changed while it ran", async () => {
    // A 401 elsewhere on the page cleared it mid-flight.
    reply(() => {
      storage.map.delete(KEY_STORAGE);
      return 200;
    }, 200);
    await migrateLegacyKey(KEY);
    expect(storage.map.has(KEY_STORAGE)).toBe(false);

    // Another tab finished first.
    storage.map.set(KEY_STORAGE, KEY);
    reply(() => {
      storage.map.set(KEY_STORAGE, SESSION_MARKER);
      return 401;
    });
    await migrateLegacyKey(KEY);
    expect(storage.map.get(KEY_STORAGE)).toBe(SESSION_MARKER);
  });
});

describe("withAdminAuth", () => {
  it("leaves requests alone when the session cookie does the work", () => {
    const init: RequestInit = { method: "PATCH", body: "{}", headers: { "Content-Type": "application/json" } };
    expect(withAdminAuth(SESSION_MARKER, init)).toBe(init);
    expect(new Headers(withAdminAuth(SESSION_MARKER, init).headers).has("x-admin-key")).toBe(false);
    expect(withAdminAuth(SESSION_MARKER)).toEqual({});
    expect(withAdminAuth(null, init)).toBe(init);
  });

  it("sends an actual key as x-admin-key, keeping everything else", () => {
    const signal = new AbortController().signal;
    const out = withAdminAuth(KEY, {
      method: "POST",
      body: "{}",
      cache: "no-store",
      signal,
      headers: { "Content-Type": "application/json" },
    });
    const headers = new Headers(out.headers);
    expect(headers.get("x-admin-key")).toBe(KEY);
    expect(headers.get("content-type")).toBe("application/json");
    expect(out).toMatchObject({ method: "POST", body: "{}", cache: "no-store", signal });
    expect(new Headers(withAdminAuth(KEY).headers).get("x-admin-key")).toBe(KEY);
  });
});

describe("stored session marker", () => {
  it("tells a legacy key from the marker", () => {
    expect(isLegacyKey(KEY)).toBe(true);
    expect(isLegacyKey(SESSION_MARKER)).toBe(false);
    expect(isLegacyKey(null)).toBe(false);
    expect(isLegacyKey("")).toBe(false);
  });

  it("remembers and forgets", () => {
    rememberSession();
    expect(readStoredCredential()).toBe(SESSION_MARKER);
    forgetSession();
    expect(readStoredCredential()).toBeNull();
  });

  it("keeps the browser marked as staff for the first-party tracker", () => {
    // lib/analytics records nothing where anything is stored under STAFF_KEY.
    expect(STAFF_KEY).toBe(KEY_STORAGE);
    rememberSession();
    expect(Boolean(storage.getItem(STAFF_KEY))).toBe(true);
  });

  it("survives blocked storage", () => {
    storage.blocked = true;
    expect(readStoredCredential()).toBeNull();
    expect(() => rememberSession()).not.toThrow();
    expect(() => forgetSession()).not.toThrow();
  });
});

describe("renewAdminSession", () => {
  it("re-checks the session with a GET and never throws", async () => {
    reply(200);
    renewAdminSession();
    expect(calls()[0].url).toBe("/api/admin/session");
    expect(calls()[0].init?.method ?? "GET").toBe("GET");

    reply(new TypeError("Failed to fetch"));
    expect(() => renewAdminSession()).not.toThrow();
    await Promise.resolve();

    fetchMock.mockImplementationOnce(() => {
      throw new Error("fetch blew up synchronously");
    });
    expect(() => renewAdminSession()).not.toThrow();
  });
});
