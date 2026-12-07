/**
 * Session refresh + route guarding, called from src/middleware.ts.
 *
 * Follows the @supabase/ssr middleware pattern: build a response up front,
 * mirror every cookie the client refreshes onto both the forwarded request
 * and the response, and make no auth decision before getClaims() has run.
 *
 * Guards (the matcher in src/middleware.ts limits us to these paths):
 *   signed-out on /account/** -> /login?next=<path>
 *   signed-in  on /login      -> /account (or a sanitised ?next)
 */

import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { sanitizeNextPath } from "./redirect";
import { cfVisitorScheme } from "@/lib/request-scheme";

/**
 * Whether this request is known to have arrived over HTTPS (security audit
 * SEC-04). The Worker sees the visitor's real scheme in the request URL; if
 * x-forwarded-proto is present it has to agree. Any doubt gives false, which
 * leaves the cookie options exactly as they were: a Secure cookie sent to an
 * http:// visitor is dropped by the browser and would sign them straight back
 * out, and plain-HTTP visitors must keep working until Cloudflare redirects
 * all of them.
 */
function isHttpsRequest(request: NextRequest): boolean {
  // Cloudflare's own record of the scheme, where present, can only veto.
  if (cfVisitorScheme(request.headers.get("cf-visitor")) === "http") return false;
  if (request.nextUrl.protocol !== "https:") return false;
  const forwarded = request.headers.get("x-forwarded-proto");
  return (
    forwarded === null ||
    forwarded.split(",")[0].trim().toLowerCase() === "https"
  );
}

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });
  const secure = isHttpsRequest(request);

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      // Only `secure`: @supabase/ssr spreads this over its defaults (path,
      // sameSite, maxAge), and a `name` would change the storage key.
      ...(secure ? { cookieOptions: { secure: true } } : {}),
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  // Refreshes the session if expired. Do not run logic between client
  // creation and this call — the cookie mirroring above depends on it.
  const { data } = await supabase.auth.getClaims();
  const isSignedIn = Boolean(data?.claims);

  const path = request.nextUrl.pathname;

  const redirectTo = (target: string) => {
    const url = request.nextUrl.clone();
    const [pathname, query] = target.split("?");
    url.pathname = pathname;
    url.search = query ? `?${query}` : "";
    const redirect = NextResponse.redirect(url);
    // Carry any refreshed session cookies onto the redirect response.
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      redirect.cookies.set(cookie);
    });
    return redirect;
  };

  if (!isSignedIn && (path === "/account" || path.startsWith("/account/"))) {
    return redirectTo(`/login?next=${encodeURIComponent(path)}`);
  }

  if (isSignedIn && path === "/login") {
    return redirectTo(
      sanitizeNextPath(request.nextUrl.searchParams.get("next")),
    );
  }

  return supabaseResponse;
}
