import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A fake Supabase covering exactly the calls /api/checkout makes on the PayFast
// path, plus the analytics RPC. The point of these tests: the attribution
// snapshot can never change what checkout answers.
const H = vi.hoisted(() => {
  const ORDER = "c1111111-1111-4111-8111-111111111111";
  const PRODUCT = {
    id: "b1111111-1111-4111-8111-111111111111",
    name: "Belle Ring",
    slug: "belle-ring-gold",
    price: 560,
    image_url: null,
    in_stock: true,
    quantity: 5,
    categories: { slug: "rings" },
  };
  const CODE = {
    id: "e1111111-1111-4111-8111-111111111111",
    code: "SAVE10",
    discount_type: "percentage",
    discount_value: 10,
    min_order_amount: 0,
    max_uses: null,
    uses_count: 0,
    expires_at: null,
    active: true,
    email: null,
    created_at: "2026-01-01T00:00:00Z",
  };
  const state = {
    log: [] as string[],
    rpcCalls: [] as { name: string; p: Record<string, unknown> }[],
    rpcMode: "ok" as "ok" | "error" | "throw" | "hang",
    orderInsert: null as Record<string, unknown> | null,
    // Workers env seen by the rate limiter; null = not running on Workers.
    workersEnv: null as Record<string, unknown> | null,
  };
  const client = {
    from(table: string) {
      if (table === "products") {
        return { select: () => ({ in: async () => ({ data: [PRODUCT], error: null }) }) };
      }
      if (table === "discount_codes") {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: CODE, error: null }) }) }),
        };
      }
      if (table === "orders") {
        return {
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                state.log.push("orders.insert");
                state.orderInsert = row;
                return { data: { id: ORDER }, error: null };
              },
            }),
          }),
          update: () => ({ eq: async () => ({ error: null }) }),
          delete: () => ({ eq: async () => ({ error: null }) }),
        };
      }
      if (table === "order_items") {
        return {
          insert: async () => {
            state.log.push("order_items.insert");
            return { error: null };
          },
          delete: () => ({ eq: async () => ({ error: null }) }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
    rpc(name: string, args: { p: Record<string, unknown> }) {
      state.log.push(`rpc:${name}`);
      if (name === "redeem_discount_code") {
        return Promise.resolve({ data: true, error: null });
      }
      state.rpcCalls.push({ name, p: args.p });
      if (state.rpcMode === "throw") throw new Error("boom");
      const result =
        state.rpcMode === "error"
          ? { data: null, error: { code: "PGRST202", message: "missing" } }
          : { data: null, error: null };
      const promise = state.rpcMode === "hang" ? new Promise(() => undefined) : Promise.resolve(result);
      const q = {
        abortSignal: () => q,
        then: (a: (v: unknown) => unknown, b: (e: unknown) => unknown) => promise.then(a, b),
      };
      return q;
    },
  };
  return { ORDER, CODE, state, client };
});

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (!H.state.workersEnv) throw new Error("not running on Workers");
    return { env: H.state.workersEnv };
  },
}));

vi.mock("@/lib/supabase-server", () => ({ createServerSupabase: () => H.client }));
vi.mock("@/lib/auth/server", () => ({ getVerifiedUser: async () => null }));
vi.mock("@/lib/payfast", () => ({
  buildPaymentRequest: () => ({
    paymentUrl: "https://sandbox.payfast.co.za/eng/process",
    formData: { m_payment_id: H.ORDER },
  }),
}));
vi.mock("@/lib/shipping-rates", async () => {
  const shipping = await import("@/lib/shipping");
  return { loadShippingRates: async () => shipping.ratesFromRows(null) };
});
vi.mock("@/lib/analytics/server/geo", () => ({ readGeo: () => ({ country: "ZA", city: null }) }));

import { POST } from "./route";

const ATTRIBUTION = {
  visitorId: "11111111-1111-4111-8111-111111111111",
  sessionId: "a1111111-1111-4111-8111-111111111111",
  firstTouch: {
    id: "d1111111-1111-4111-8111-111111111111",
    at: "2026-11-20T10:00:00.000Z",
    landingPath: "/",
    referrerHost: null,
    utmSource: "instagram",
    utmMedium: "social",
    utmCampaign: "2026-11_launch",
    utmContent: null,
    utmTerm: null,
    utmId: null,
    clickIdType: null,
    clickId: null,
    inApp: null,
  },
  lastTouch: null,
  touchCount: 1,
  fbclid: null,
  fbp: null,
  fbc: null,
};

function checkout(attribution?: unknown) {
  return new Request("http://localhost:3000/api/checkout", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "UA/1.0" },
    body: JSON.stringify({
      customer: {
        email: "thandi@example.com",
        firstName: "Thandi",
        lastName: "Mokoena",
        addressLine1: "1 Long St",
        city: "Cape Town",
        postalCode: "8001",
        country: "ZA",
      },
      lines: [{ id: "b1111111-1111-4111-8111-111111111111", quantity: 1 }],
      shippingMethod: "pudo_locker",
      ...(attribution === undefined ? {} : { attribution }),
    }),
  });
}

async function run(attribution?: unknown) {
  const res = await POST(checkout(attribution));
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  H.state.log = [];
  H.state.rpcCalls = [];
  H.state.rpcMode = "ok";
  H.state.orderInsert = null;
  H.state.workersEnv = null;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("POST /api/checkout with first-party attribution", () => {
  it("answers the same with or without attribution, and records it once after the order", async () => {
    const without = await run();
    expect(without.status).toBe(200);
    expect(without.body).toMatchObject({ success: true, orderId: H.ORDER });
    expect(H.state.rpcCalls).toHaveLength(0);

    H.state.log = [];
    const withIt = await run(ATTRIBUTION);
    expect(withIt).toEqual(without);
    expect(H.state.rpcCalls).toHaveLength(1);
    expect(H.state.rpcCalls[0]).toMatchObject({
      name: "analytics_attribute_order",
      p: { order_id: H.ORDER, first_touch: { channel: "Organic social" } },
    });
    expect(H.state.log.indexOf("rpc:analytics_attribute_order")).toBeGreaterThan(
      H.state.log.indexOf("order_items.insert"),
    );
  });

  it.each(["error", "throw"] as const)("answers the same when the analytics RPC %ss", async (mode) => {
    const baseline = await run();
    H.state.rpcMode = mode;
    expect(await run(ATTRIBUTION)).toEqual(baseline);
  });

  it("answers the same for a junk attribution claim, without calling the RPC", async () => {
    const baseline = await run();
    expect(await run({ visitorId: "nope", hack: true })).toEqual(baseline);
    expect(H.state.rpcCalls).toHaveLength(0);
  });

  it("doesn't hang checkout when the analytics RPC never answers", async () => {
    const baseline = await run();
    H.state.rpcMode = "hang";
    const started = Date.now();
    expect(await run(ATTRIBUTION)).toEqual(baseline);
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

// A valid checkout body, with overrides for the security-audit tests below.
function body(overrides: { customer?: Record<string, unknown>; [k: string]: unknown } = {}) {
  const { customer, ...rest } = overrides;
  return {
    customer: {
      email: "thandi@example.com",
      firstName: "Thandi",
      lastName: "Mokoena",
      addressLine1: "1 Long St",
      city: "Cape Town",
      postalCode: "8001",
      country: "ZA",
      ...customer,
    },
    lines: [{ id: "b1111111-1111-4111-8111-111111111111", quantity: 1 }],
    shippingMethod: "pudo_locker",
    ...rest,
  };
}

async function post(raw: string, headers: Record<string, string> = {}) {
  const res = await POST(
    new Request("http://localhost:3000/api/checkout", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: raw,
    }),
  );
  return { status: res.status, body: await res.json() };
}

describe("POST /api/checkout security-audit guards", () => {
  it("still places a normal order, with no discount code id", async () => {
    const res = await post(JSON.stringify(body()));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, orderId: H.ORDER });
    expect(H.state.orderInsert).toMatchObject({ discount_code_id: null, discount_code: null });
  });

  it("records which discount code row the order consumed (SEC-08)", async () => {
    const res = await post(JSON.stringify(body({ discountCode: "save10" })));
    expect(res.status).toBe(200);
    expect(H.state.orderInsert).toMatchObject({
      discount_code: "SAVE10",
      discount_code_id: H.CODE.id,
      discount_amount: 56,
    });
    expect(H.state.log).toContain("rpc:redeem_discount_code");
  });

  it("turns away a client over its rate limit before doing any work (SEC-05)", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    H.state.workersEnv = { RL_CHECKOUT: { limit } };
    const res = await post(JSON.stringify(body()), { "cf-connecting-ip": "196.25.1.2" });
    expect(res).toEqual({ status: 429, body: { error: "rate_limited" } });
    expect(limit).toHaveBeenCalledWith({ key: "196.25.1.2" });
    expect(H.state.orderInsert).toBeNull();
  });

  it("carries on when the client is under its limit or the limiter is down", async () => {
    H.state.workersEnv = { RL_CHECKOUT: { limit: async () => ({ success: true }) } };
    expect((await post(JSON.stringify(body()), { "cf-connecting-ip": "196.25.1.2" })).status).toBe(200);
    H.state.workersEnv = {
      RL_CHECKOUT: {
        limit: async () => {
          throw new Error("down");
        },
      },
    };
    expect((await post(JSON.stringify(body()), { "cf-connecting-ip": "196.25.1.2" })).status).toBe(200);
  });

  it("refuses an oversized body, declared or not (SEC-09)", async () => {
    const huge = JSON.stringify(body({ padding: "x".repeat(70 * 1024) }));
    expect(await post(huge)).toEqual({ status: 413, body: { error: "payload_too_large" } });
    expect(await post(JSON.stringify(body()), { "content-length": String(65 * 1024) })).toEqual({
      status: 413,
      body: { error: "payload_too_large" },
    });
    expect(H.state.orderInsert).toBeNull();
  });

  it("refuses a body that isn't a JSON object", async () => {
    expect((await post("null")).status).toBe(400);
    expect((await post("not json")).status).toBe(400);
  });

  it("refuses over-long customer fields with a readable message (SEC-09)", async () => {
    const res = await post(
      JSON.stringify(body({ customer: { firstName: "A".repeat(101), city: "C".repeat(101) } })),
    );
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "validation_failed",
      details: ["First name is too long (100 characters max)", "City is too long (100 characters max)"],
    });
    expect(H.state.orderInsert).toBeNull();
  });

  it("accepts fields right at the limit", async () => {
    const res = await post(
      JSON.stringify(body({ customer: { firstName: "A".repeat(100), addressLine1: "B".repeat(200) } })),
    );
    expect(res.status).toBe(200);
  });

  it("answers product_unavailable for a cart line that isn't a product id", async () => {
    const res = await post(JSON.stringify(body({ lines: [{ id: "not-a-uuid", quantity: 1 }] })));
    expect(res).toEqual({ status: 409, body: { error: "product_unavailable" } });
    expect(H.state.orderInsert).toBeNull();
  });
});
