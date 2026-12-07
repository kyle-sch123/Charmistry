/**
 * Shared admin auth for the internal admin tools (/admin/fulfil,
 * /admin/catalogue, /admin/analytics) and every /api/admin route behind them.
 *
 * Two ways in, both checked against the ADMIN_FULFILMENT_KEY server secret and
 * both fail-closed (with the secret unset, everything is 401):
 *
 * 1. An `x-admin-key: <key>` header. Kept for scripts, and for any admin tab
 *    still running the client from before the session cookie existed.
 * 2. The session cookie set by POST /api/admin/session (security audit SEC-06),
 *    which is what the admin pages use. It is httpOnly, so no script on the
 *    page (the storefront's third-party tags included) can read it, and its
 *    value is an HMAC derived from the key, never the key itself, so rotating
 *    the key signs every session out. A cookie-authenticated request that
 *    changes something must also come from our own origin: CSRF defence in
 *    depth on top of SameSite=Strict.
 *
 * Every comparison is constant time (both sides SHA-256'd so timingSafeEqual
 * always gets equal-length buffers).
 *
 * isAuthorized() must stay synchronous. Every route calls it as
 * `if (!isAuthorized(request))`, and a Promise there is always truthy, so an
 * async version would let every request through. The failure response, which
 * carries the rate limit, is the separate async adminUnauthorizedResponse().
 *
 * Because this imports `node:crypto`, any route that uses it must declare
 * `export const runtime = "nodejs"`.
 */

import crypto from "node:crypto";
import { isRateLimited, rateLimitedResponse } from "@/lib/rate-limit";

/** The session cookie. Scoped to the admin APIs, so no page request carries it. */
export const ADMIN_SESSION_COOKIE = "charmistry_admin_session";
export const ADMIN_SESSION_PATH = "/api/admin";
/** 180 days, in seconds. The admin pages renew it on every visit. */
export const ADMIN_SESSION_MAX_AGE = 180 * 24 * 60 * 60;

/** Fixed HMAC input. Changing it signs every session out, like rotating the key. */
const SESSION_LABEL = "charmistry-admin-session:v1";

/** A cookie alone may authorize these from anywhere SameSite lets it through: they change nothing. */
const SAFE_METHODS = new Set(["GET", "HEAD"]);

const NO_STORE = { "Cache-Control": "no-store" };

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value).digest();
}

/** Constant-time string equality, whatever the two lengths are. */
function safeEqual(a: string, b: string): boolean {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

/** True when `provided` is the admin key. Always false while the key is unset. */
export function isAdminKey(provided: unknown): provided is string {
  const expected = process.env.ADMIN_FULFILMENT_KEY;
  if (!expected || typeof provided !== "string" || !provided) return false;
  return safeEqual(expected, provided);
}

/** The session cookie's value for a key: HMAC-SHA256 of a fixed label, keyed with the key. */
export function sessionTokenFor(key: string): string {
  return crypto.createHmac("sha256", key).update(SESSION_LABEL).digest("hex");
}

/** Every value sent under one cookie name (a browser sends one per matching path). */
function cookieValues(request: Request, name: string): string[] {
  const header = request.headers.get("cookie");
  if (!header) return [];
  const values: string[] = [];
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    if (eq !== -1 && pair.slice(0, eq).trim() === name) {
      values.push(pair.slice(eq + 1).trim());
    }
  }
  return values;
}

/**
 * True when any session cookie on the request is valid for `key`. Every value
 * is checked, so a stray cookie of the same name on a longer path (which the
 * browser would list first) can't shadow the real one.
 */
function hasValidSession(request: Request, key: string): boolean {
  const expected = sessionTokenFor(key);
  let valid = false;
  for (const value of cookieValues(request, ADMIN_SESSION_COOKIE)) {
    if (value && safeEqual(expected, value)) valid = true;
  }
  return valid;
}

/** The hosts this request was addressed to, as the browser and any proxy in front of us saw them. */
function requestHosts(request: Request): Set<string> {
  const hosts = new Set<string>();
  const add = (value: string | null | undefined) => {
    const host = value?.split(",")[0].trim().toLowerCase();
    if (host) hosts.add(host);
  };
  add(request.headers.get("host"));
  add(request.headers.get("x-forwarded-host"));
  try {
    add(new URL(request.url).host);
  } catch {
    // a malformed URL adds nothing
  }
  return hosts;
}

/**
 * False when a browser marks this request as coming from another site.
 *
 * Browsers send Origin on every request that isn't GET/HEAD, so a foreign host
 * there is a cross-site request riding the cookie. No Origin at all (curl,
 * server-side scripts) is allowed: such a client must already hold the cookie
 * value, which is as good as holding the key. A request the browser itself
 * labels same-origin (Sec-Fetch-Site, which no page can forge) is allowed even
 * when Origin can't be compared: browsers send `Origin: null` on same-origin
 * requests under `Referrer-Policy: no-referrer`, and a dev proxy may rewrite
 * Host. Without that label, a "null" or unparseable Origin is refused.
 */
export function isSameOriginRequest(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  if (request.headers.get("sec-fetch-site") === "same-origin") return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  return originHost !== "" && requestHosts(request).has(originHost);
}

/**
 * True when the request carries the admin key in `x-admin-key` or a valid
 * session cookie. For anything but GET/HEAD, the cookie only counts when the
 * request also comes from our own origin. Synchronous on purpose (see above).
 */
export function isAuthorized(request: Request): boolean {
  const key = process.env.ADMIN_FULFILMENT_KEY;
  if (!key) return false;

  const headerKey = request.headers.get("x-admin-key");
  if (headerKey && safeEqual(key, headerKey)) return true;

  if (!hasValidSession(request, key)) return false;
  return SAFE_METHODS.has(request.method.toUpperCase()) || isSameOriginRequest(request);
}

/**
 * The response for a request that failed isAuthorized() or offered a wrong
 * key: 429 once this client has failed too often (RL_ADMIN_AUTH), otherwise
 * the usual 401. Only failures reach this, so a correct key or a valid session
 * is never limited. The limiter fails open: without its binding (local dev,
 * tests) this is always the 401. Neither may be cached.
 */
export async function adminUnauthorizedResponse(request: Request): Promise<Response> {
  if (await isRateLimited("RL_ADMIN_AUTH", request)) {
    const limited = rateLimitedResponse();
    limited.headers.set("Cache-Control", "no-store");
    return limited;
  }
  return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
}

/**
 * Whether the visitor's request is known to have arrived over HTTPS. The
 * proxy's record wins over the URL, in both directions: OpenNext hands Next a
 * request whose socket always claims to be encrypted, so behind it the URL
 * (and an x-forwarded-proto Next fills in itself) can say https for a
 * plain-http visit. Cloudflare's own cf-visitor header is checked first.
 */
function arrivedOverHttps(request: Request): boolean {
  const visitor = request.headers.get("cf-visitor");
  if (visitor) {
    try {
      const scheme: unknown = JSON.parse(visitor)?.scheme;
      if (scheme === "https" || scheme === "http") return scheme === "https";
    } catch {
      // malformed: fall through to the other signals
    }
  }
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  if (forwarded === "https" || forwarded === "http") return forwarded === "https";
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * A Set-Cookie value for the session. Secure only when the request is known
 * to be HTTPS, so the admin keeps working over plain http until Cloudflare
 * forces HTTPS (SEC-04).
 */
function sessionCookie(request: Request, value: string, maxAge: number): string {
  const attributes = [
    `${ADMIN_SESSION_COOKIE}=${value}`,
    `Path=${ADMIN_SESSION_PATH}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Strict",
  ];
  if (arrivedOverHttps(request)) attributes.push("Secure");
  return attributes.join("; ");
}

/** Set-Cookie for a new or renewed session. Only for a request already verified against `key`. */
export function sessionCookieFor(request: Request, key: string): string {
  return sessionCookie(request, sessionTokenFor(key), ADMIN_SESSION_MAX_AGE);
}

/** Set-Cookie that removes the session from this browser. */
export function clearedSessionCookie(request: Request): string {
  return sessionCookie(request, "", 0);
}
