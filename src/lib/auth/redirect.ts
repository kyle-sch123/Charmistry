/**
 * Post-auth redirect target sanitiser.
 *
 * The `next` query param flows through /login, /auth/callback, and
 * /auth/confirm. Anything that isn't a same-site path ("/x", not "//evil.com"
 * or "https://evil.com") would turn the auth flow into an open redirect, so
 * everything else collapses to the fallback.
 *
 * Prefix checks alone are not enough. URL parsers silently drop tabs and
 * newlines, so "/\t/evil.example" passes a "//" check and then resolves to
 * https://evil.example/. Control characters and backslashes are therefore
 * refused outright, and the URL parser itself has the final say: the target
 * must resolve against a throwaway origin without leaving it.
 */

const PROBE_ORIGIN = "https://x.invalid";

/** C0 controls (tab, newline, CR, ...), DEL, and the backslash. */
function hasUnsafeChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

export function sanitizeNextPath(
  raw: string | null | undefined,
  fallback = "/account",
): string {
  if (!raw || hasUnsafeChar(raw)) return fallback;
  if (!raw.startsWith("/") || raw.startsWith("//")) return fallback;

  let resolved: URL;
  try {
    resolved = new URL(raw, PROBE_ORIGIN);
  } catch {
    return fallback;
  }
  if (resolved.origin !== PROBE_ORIGIN) return fallback;

  const path = resolved.pathname + resolved.search + resolved.hash;
  // Dot segments can normalise into a protocol-relative path: "/.//evil.example"
  // stays on the probe origin, but its pathname is "//evil.example", which
  // `new URL(next, origin)` and router.replace() would send off-site.
  if (path.startsWith("//")) return fallback;
  return path;
}
