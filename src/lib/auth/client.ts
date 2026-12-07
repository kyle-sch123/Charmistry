/**
 * Cookie-backed Supabase browser client — the ONLY client that owns auth
 * state in the browser.
 *
 * Sessions live in cookies (via @supabase/ssr) so Server Components, Route
 * Handlers, and middleware can all see them. The plain anon singleton in
 * src/lib/supabase.ts is for catalogue reads only and has its auth machinery
 * disabled — creating a second session-owning GoTrue client would make the
 * two fight over storage.
 *
 * Secure cookies (security audit SEC-04) are conditional on purpose. A
 * browser refuses to store a Secure cookie written from an http:// page, so
 * an unconditional flag would break sign-in for anyone still reaching the
 * site over plain HTTP until Cloudflare redirects all of it. The flag is set
 * only when this page is served over https:; on http, or wherever the scheme
 * can't be read, the options stay exactly as they were. Only `secure` is
 * passed: @supabase/ssr spreads it over its own defaults (path, sameSite,
 * maxAge), and a `name` here would change the session's storage key.
 */

import { createBrowserClient } from "@supabase/ssr";

function isHttpsPage(): boolean {
  return (
    typeof window !== "undefined" && window.location?.protocol === "https:"
  );
}

export function getAuthBrowserClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    isHttpsPage() ? { cookieOptions: { secure: true } } : undefined,
  );
}
