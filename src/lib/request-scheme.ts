/**
 * The visitor's scheme as Cloudflare recorded it, from the `cf-visitor`
 * request header (`{"scheme":"https"}`), or null when the header is absent or
 * unreadable (local dev, tests).
 *
 * Why it matters (security audit SEC-04): behind OpenNext, Next.js fills in a
 * missing x-forwarded-proto from a socket that always claims to be encrypted,
 * so on its own that header can say "https" for a plain-http visit. Cloudflare
 * sets cf-visitor itself, so where it's present it has the final say on
 * whether a cookie may be marked Secure.
 */
export function cfVisitorScheme(header: string | null | undefined): "http" | "https" | null {
  if (!header) return null;
  try {
    const scheme: unknown = JSON.parse(header)?.scheme;
    return scheme === "https" || scheme === "http" ? scheme : null;
  } catch {
    return null;
  }
}
