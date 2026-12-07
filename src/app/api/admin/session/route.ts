/**
 * Admin session: trades the admin key for an httpOnly cookie, so the admin
 * pages never keep the key anywhere a script can read it (security audit
 * SEC-06). What the cookie is and how it's checked lives in lib/admin-auth.
 *
 * POST   { key } sets the session cookie when `key` is ADMIN_FULFILMENT_KEY;
 *        otherwise 401, or 429 after too many failures from one client.
 * GET    200 while the session (or an `x-admin-key` header) is valid, and
 *        renews the cookie for another 180 days, so an owner who keeps using
 *        the admin is never asked for the key again; 401/429 otherwise. The
 *        pages also call it right after POST to confirm the browser kept the
 *        cookie (it won't if cookies are blocked).
 * DELETE clears the cookie. Needs no auth: it only signs out the browser that
 *        sends it.
 *
 * POST and DELETE refuse a request a browser marks as cross-site (403), so a
 * page elsewhere can't make visitors' browsers guess keys for it.
 */

import {
  adminUnauthorizedResponse,
  clearedSessionCookie,
  isAdminKey,
  isAuthorized,
  isSameOriginRequest,
  sessionCookieFor,
} from "@/lib/admin-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function withCookie(setCookie: string): Response {
  return Response.json(
    { ok: true },
    { status: 200, headers: { "Cache-Control": "no-store", "Set-Cookie": setCookie } },
  );
}

function crossSite(): Response {
  return Response.json(
    { error: "cross_site" },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) return crossSite();

  let key: unknown = null;
  try {
    const body = (await request.json()) as { key?: unknown } | null;
    key = body?.key ?? null;
  } catch {
    // not JSON: handled as a missing key
  }
  if (!isAdminKey(key)) return adminUnauthorizedResponse(request);

  return withCookie(sessionCookieFor(request, key));
}

export async function GET(request: Request) {
  const key = process.env.ADMIN_FULFILMENT_KEY;
  if (!key || !isAuthorized(request)) return adminUnauthorizedResponse(request);

  return withCookie(sessionCookieFor(request, key));
}

export async function DELETE(request: Request) {
  if (!isSameOriginRequest(request)) return crossSite();

  return withCookie(clearedSessionCookie(request));
}
