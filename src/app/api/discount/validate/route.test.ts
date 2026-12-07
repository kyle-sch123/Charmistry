/**
 * POST /api/discount/validate — the per-IP limit on code checks (security
 * audit SEC-05 / SEC-19). Over the limit is a 429 before any lookup; under it,
 * or whenever the limiter can't decide, the route behaves exactly as before.
 *
 * resolveDiscount is stubbed (its rules have their own tests in
 * lib/discounts.test.ts); the real rate limiter runs against a stand-in for
 * the Workers runtime.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  env: null as Record<string, unknown> | null,
  resolve: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock("@/lib/supabase-server", () => ({ createServerSupabase: () => ({ marker: "service-role" }) }));
vi.mock("@/lib/discounts", () => ({
  resolveDiscount: (...args: unknown[]) => H.resolve(...args),
}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (!H.env) throw new Error("not running on Workers");
    return { env: H.env };
  },
}));

import { POST } from "./route";

const IP = { "cf-connecting-ip": "196.25.1.2" };
const BODY = { code: "WELCOME10", subtotal: 600, email: "Thandi@Example.com" };

async function validate(body: unknown, headers: Record<string, string> = {}) {
  const res = await POST(
    new Request("http://test.local/api/discount/validate", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, headers: res.headers, json: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  H.env = null;
  H.resolve.mockReset();
  H.resolve.mockResolvedValue({
    code: { code: "WELCOME10", discount_type: "percentage", discount_value: "10" },
    amount: 60,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/discount/validate — rate limit", () => {
  it("turns away an address over its limit before looking the code up", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    H.env = { RL_DISCOUNT: { limit } };

    const { status, headers, json } = await validate(BODY, IP);

    expect(status).toBe(429);
    expect(headers.get("Retry-After")).toBe("60");
    expect(json).toEqual({ error: "rate_limited" });
    expect(limit).toHaveBeenCalledWith({ key: "196.25.1.2" });
    expect(H.resolve).not.toHaveBeenCalled();
  });

  it("answers exactly as before when under the limit", async () => {
    H.env = { RL_DISCOUNT: { limit: async () => ({ success: true }) } };

    const { status, json } = await validate(BODY, IP);

    expect(status).toBe(200);
    expect(json).toEqual({
      success: true,
      code: "WELCOME10",
      discount_type: "percentage",
      discount_value: 10,
      amount: 60,
    });
    expect(H.resolve).toHaveBeenCalledWith({ marker: "service-role" }, "WELCOME10", 600, "thandi@example.com");
  });

  it("still reports a rejected code the same way", async () => {
    H.resolve.mockResolvedValueOnce("expired");

    const { status, json } = await validate(BODY, IP);

    expect(status).toBe(400);
    expect(json).toEqual({ error: "expired" });
  });

  it("lets the check through when the limiter can't decide", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    H.env = {
      RL_DISCOUNT: {
        limit: async () => {
          throw new Error("binding unavailable");
        },
      },
    };
    expect((await validate(BODY, IP)).status).toBe(200);
    H.env = { RL_DISCOUNT: { limit: async () => ({ success: false }) } };
    expect((await validate(BODY)).status).toBe(200); // no client IP
    H.env = null;
    expect((await validate(BODY, IP)).status).toBe(200); // not on Workers

    expect(H.resolve).toHaveBeenCalledTimes(3);
  });
});
