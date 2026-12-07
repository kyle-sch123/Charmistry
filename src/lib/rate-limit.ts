/**
 * Per-client rate limits for the public write endpoints (security audit
 * SEC-05), backed by Cloudflare's Workers Rate Limiting bindings declared in
 * wrangler.toml.
 *
 * Why this shape:
 * - Fails open. Outside the Workers runtime (local `next dev`, tests) there is
 *   no binding, and a missing binding, a missing client IP or any error from
 *   the binding all mean "allow". A limiter must never be the thing that takes
 *   checkout down; it only turns away a burst from one client.
 * - Keyed on the client IP as Cloudflare saw it (`cf-connecting-ip`, which
 *   Cloudflare sets itself, so a visitor can't forge it). Several real people
 *   can share one IP (mobile carrier NAT), so the limits in wrangler.toml are
 *   set well above anything one shopper does. IPv6 addresses are grouped by
 *   their /64 prefix, the block one household or device is normally given, so
 *   rotating addresses inside it doesn't reset the count.
 * - Counts are per Cloudflare location and approximate (Cloudflare's design),
 *   which is fine for stopping scripted floods.
 */

import { getCloudflareContext } from "@opennextjs/cloudflare";

/** Binding names, one per limit, as declared under [[ratelimits]] in wrangler.toml. */
export type RateLimiterName =
  | "RL_CHECKOUT"
  | "RL_SUBSCRIBE"
  | "RL_REVIEWS"
  | "RL_DISCOUNT"
  | "RL_COLLECT"
  | "RL_ADMIN_AUTH";

interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** The client IP Cloudflare reported, or null outside Cloudflare. */
export function clientIp(request: Request): string | null {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  return ip ? ip : null;
}

/**
 * The rate-limit key for an IP: IPv4 as-is, IPv6 reduced to its /64 prefix.
 * Anything that doesn't parse as IPv6 is used verbatim.
 */
export function rateLimitKeyForIp(ip: string): string {
  if (!ip.includes(":")) return ip;
  const address = ip.split("%")[0].toLowerCase();
  // IPv4-mapped / embedded IPv4 forms are rare from Cloudflare; keep them whole.
  if (address.includes(".")) return address;

  const halves = address.split("::");
  if (halves.length > 2) return address;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return address;

  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return address;
  const prefix = groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(":");
  return `${prefix}::/64`;
}

function bindingFor(name: RateLimiterName): RateLimitBinding | null {
  try {
    // Throws outside the Workers runtime (local `next dev`, tests).
    const env = getCloudflareContext().env as unknown as Record<string, unknown>;
    const binding = env[name] as RateLimitBinding | undefined;
    return binding && typeof binding.limit === "function" ? binding : null;
  } catch {
    return null;
  }
}

/**
 * True only when the named limit is configured and this client is over it.
 * Every other outcome (no binding, no IP, binding error) returns false, so the
 * request proceeds exactly as it would without a limiter.
 */
export async function isRateLimited(
  name: RateLimiterName,
  request: Request,
): Promise<boolean> {
  const ip = clientIp(request);
  if (!ip) return false;
  const binding = bindingFor(name);
  if (!binding) return false;
  try {
    const { success } = await binding.limit({ key: rateLimitKeyForIp(ip) });
    return success === false;
  } catch (err) {
    console.warn("rate-limit: binding call failed, allowing request", { name, err });
    return false;
  }
}

/** The response for a client that's over its limit. */
export function rateLimitedResponse(): Response {
  return Response.json(
    { error: "rate_limited" },
    { status: 429, headers: { "Retry-After": "60" } },
  );
}
