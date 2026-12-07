/**
 * User-scoped Supabase server client (anon key + the caller's session
 * cookies). Queries run under RLS as the signed-in user — use this for
 * everything in the /account area so the database, not the page code, is
 * what scopes data to its owner.
 *
 * For privileged writes that bypass RLS, keep using createServerSupabase()
 * from supabase-server.ts (service role).
 *
 * Never derive auth decisions from getSession() on the server — it reads the
 * cookie without verifying it. getVerifiedUser() goes through auth.getUser(),
 * which validates the JWT against the auth server.
 */

import { cookies, headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import { createServerClient } from "@supabase/ssr";
import type { User } from "@supabase/supabase-js";
import { cfVisitorScheme } from "@/lib/request-scheme";

/**
 * Whether this request is known to have arrived over HTTPS (security audit
 * SEC-04). Server Components and Route Handlers can't see the request URL.
 * Cloudflare's cf-visitor header decides when present; otherwise
 * x-forwarded-proto does (which Next fills in itself when no proxy did, from
 * a socket OpenNext always reports as encrypted, hence cf-visitor first). A
 * missing or unreadable header, or any value but https, gives false. The cookie options then stay
 * exactly as they were, because a Secure cookie sent to an http:// visitor is
 * dropped by the browser and would sign them straight back out.
 */
async function isForwardedHttps(): Promise<boolean> {
  try {
    const requestHeaders = await headers();
    // Cloudflare's own record wins: behind OpenNext, Next fills a missing
    // x-forwarded-proto in as https even for a plain-http visit.
    const visitor = cfVisitorScheme(requestHeaders.get("cf-visitor"));
    if (visitor) return visitor === "https";
    const proto = requestHeaders.get("x-forwarded-proto");
    return proto?.split(",")[0].trim().toLowerCase() === "https";
  } catch (err) {
    // Next's own control-flow errors (dynamic bail-outs) must still propagate.
    unstable_rethrow(err);
    return false;
  }
}

export async function createAuthServerClient() {
  const cookieStore = await cookies();
  const secure = await isForwardedHttps();

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      // Only `secure`: @supabase/ssr spreads this over its defaults (path,
      // sameSite, maxAge), and a `name` would change the storage key.
      ...(secure ? { cookieOptions: { secure: true } } : {}),
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options),
            );
          } catch {
            // Server Components may not write cookies. Safe to ignore:
            // middleware refreshes sessions for every /account and /login
            // request, so the cookie a Server Component would have written
            // has already been set.
          }
        },
      },
    },
  );
}

/** The signed-in user, verified against the auth server, or null. */
export async function getVerifiedUser(): Promise<User | null> {
  try {
    const supabase = await createAuthServerClient();
    const { data, error } = await supabase.auth.getUser();
    if (error) return null;
    return data.user;
  } catch {
    return null;
  }
}
