import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A fake Supabase that records every orders update and RPC the ITN handler
// makes. PayFast's validate endpoint is mocked; everything else in lib/payfast
// (parsing, the merchant check, the logged signature checks) is real.
const H = vi.hoisted(() => {
  const ORDER = "c1111111-1111-4111-8111-111111111111";
  type Op = { op: string; args: unknown[] };
  const state = {
    valid: true,
    order: null as Record<string, unknown> | null,
    items: [{ product_id: "b1111111-1111-4111-8111-111111111111", quantity: 2 }],
    // Whether the guarded updates find their row.
    pendingUpdateMatches: true,
    paidUpdateMatches: true,
    updates: [] as { values: Record<string, unknown>; ops: Op[] }[],
    rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
  };

  function resolve(table: string, ops: Op[]) {
    const update = ops.find((o) => o.op === "update");
    if (table === "orders" && update) {
      state.updates.push({ values: update.args[0] as Record<string, unknown>, ops });
      const toPaid = ops.some((o) => o.op === "in");
      const matches = toPaid ? state.paidUpdateMatches : state.pendingUpdateMatches;
      return { data: matches ? [{ id: ORDER }] : [], error: null };
    }
    if (table === "orders") {
      return state.order
        ? { data: state.order, error: null }
        : { data: null, error: { message: "not found" } };
    }
    if (table === "order_items") return { data: state.items, error: null };
    throw new Error(`unexpected table ${table}`);
  }

  function query(table: string) {
    const ops: Op[] = [];
    const q: Record<string, unknown> = {};
    for (const m of ["select", "update", "eq", "in", "single", "maybeSingle", "returns"]) {
      q[m] = (...args: unknown[]) => {
        ops.push({ op: m, args });
        return q;
      };
    }
    q.then = (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
      Promise.resolve().then(() => resolve(table, ops)).then(ok, fail);
    return q;
  }

  const client = {
    from: (table: string) => query(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ name, args });
      return { data: true, error: null };
    },
  };
  const decrement = { calls: [] as unknown[] };
  return { ORDER, state, client, decrement };
});

vi.mock("@/lib/supabase-server", () => ({ createServerSupabase: () => H.client }));
vi.mock("@/lib/payfast", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/payfast")>()),
  validateItnWithPayFast: async () => H.state.valid,
}));
vi.mock("@/lib/inventory", () => ({
  decrementProductStock: async (_client: unknown, items: unknown) => {
    H.decrement.calls.push(items);
  },
}));
vi.mock("@/lib/klaviyo", () => ({
  isKlaviyoConfigured: () => false,
  trackKlaviyoEvent: async () => undefined,
}));
vi.mock("@/lib/meta-capi", () => ({
  isMetaCapiConfigured: () => false,
  trackMetaPurchase: async () => undefined,
}));
vi.mock("@/lib/analytics/server/attribution", () => ({ readCapiContext: async () => null }));

import { POST } from "./route";

function itn(fields: Record<string, string>) {
  const body = new URLSearchParams({
    m_payment_id: H.ORDER,
    pf_payment_id: "1089250",
    payment_status: "COMPLETE",
    item_name: "Charmistry order",
    amount_gross: "560.00",
    merchant_id: "10000100",
    ...fields,
  });
  body.append("signature", "0".repeat(32));
  return POST(
    new Request("https://charmistry.co.za/api/payfast/notify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    }),
  );
}

async function run(fields: Record<string, string> = {}) {
  const res = await itn(fields);
  return { status: res.status, text: await res.text() };
}

const rpcNames = () => H.state.rpcCalls.map((c) => c.name);

beforeEach(() => {
  process.env.PAYFAST_MERCHANT_ID = "10000100";
  process.env.PAYFAST_MERCHANT_KEY = "46f0cd694581a";
  delete process.env.PAYFAST_PASSPHRASE;
  delete process.env.RESEND_API_KEY;
  H.state.valid = true;
  H.state.order = {
    id: H.ORDER,
    status: "pending",
    total: 560,
    discount_code: null,
    email: "thandi@example.com",
  };
  H.state.pendingUpdateMatches = true;
  H.state.paidUpdateMatches = true;
  H.state.updates = [];
  H.state.rpcCalls = [];
  H.decrement.calls = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  delete process.env.PAYFAST_MERCHANT_ID;
  delete process.env.PAYFAST_MERCHANT_KEY;
  vi.restoreAllMocks();
});

describe("POST /api/payfast/notify", () => {
  it("marks a pending order paid and debits stock once (unchanged flow)", async () => {
    expect(await run()).toEqual({ status: 200, text: "OK" });
    expect(H.state.updates).toHaveLength(1);
    expect(H.state.updates[0].values).toMatchObject({
      status: "paid",
      payfast_pf_payment_id: "1089250",
    });
    expect(H.decrement.calls).toEqual([
      [{ product_id: "b1111111-1111-4111-8111-111111111111", quantity: 2 }],
    ]);
    // No discount code on the order: nothing to reclaim.
    expect(H.state.rpcCalls).toHaveLength(0);
  });

  it("still processes an ITN that carries no merchant_id (fail-safe)", async () => {
    const body = new URLSearchParams({
      m_payment_id: H.ORDER,
      payment_status: "COMPLETE",
      amount_gross: "560.00",
    });
    const res = await POST(
      new Request("https://charmistry.co.za/api/payfast/notify", {
        method: "POST",
        body: body.toString(),
      }),
    );
    expect(res.status).toBe(200);
    expect(H.state.updates[0].values).toMatchObject({ status: "paid" });
  });

  it("refuses an ITN for another merchant before anything else (SEC-03)", async () => {
    expect(await run({ merchant_id: "10000999" })).toEqual({
      status: 400,
      text: "Merchant mismatch",
    });
    expect(H.state.updates).toHaveLength(0);
    expect(H.decrement.calls).toHaveLength(0);
  });

  it("refuses an ITN PayFast doesn't vouch for (unchanged)", async () => {
    H.state.valid = false;
    expect((await run()).status).toBe(400);
    expect(H.state.updates).toHaveLength(0);
  });

  it("counts a released discount use again when the order is paid after all (SEC-08)", async () => {
    H.state.order = { ...H.state.order, status: "cancelled", discount_code: "SAVE10" };
    expect(await run()).toEqual({ status: 200, text: "OK" });
    expect(H.state.rpcCalls).toEqual([
      { name: "reclaim_order_discount", args: { p_order_id: H.ORDER } },
    ]);
  });

  it("doesn't reclaim or debit twice when another ITN won the race", async () => {
    H.state.order = { ...H.state.order, discount_code: "SAVE10" };
    H.state.paidUpdateMatches = false;
    expect(await run()).toEqual({ status: 200, text: "Already processed (race)" });
    expect(H.state.rpcCalls).toHaveLength(0);
    expect(H.decrement.calls).toHaveLength(0);
  });

  it.each([
    ["CANCELLED", "cancelled"],
    ["FAILED", "failed"],
  ])("marks a pending order %s and gives its discount use back (SEC-08)", async (pfStatus, status) => {
    expect(await run({ payment_status: pfStatus })).toEqual({
      status: 200,
      text: `Status ${pfStatus}`,
    });
    expect(H.state.updates[0].values).toEqual({ status, payfast_pf_payment_id: "1089250" });
    expect(H.state.updates[0].ops).toContainEqual({ op: "eq", args: ["status", "pending"] });
    expect(rpcNames()).toEqual(["release_order_discount"]);
  });

  it("releases nothing when a CANCELLED ITN finds the order no longer pending", async () => {
    H.state.pendingUpdateMatches = false;
    expect((await run({ payment_status: "CANCELLED" })).status).toBe(200);
    expect(H.state.rpcCalls).toHaveLength(0);
  });

  it("fails a pending order on an amount mismatch and releases its discount use", async () => {
    expect(await run({ amount_gross: "1.00" })).toEqual({ status: 200, text: "Amount mismatch" });
    expect(H.state.updates[0].values).toMatchObject({ status: "failed" });
    expect(rpcNames()).toEqual(["release_order_discount"]);
    expect(H.decrement.calls).toHaveLength(0);
  });

  it("leaves an already-paid order alone (unchanged)", async () => {
    H.state.order = { ...H.state.order, status: "paid", discount_code: "SAVE10" };
    expect(await run()).toEqual({ status: 200, text: "Already processed" });
    expect(H.state.updates).toHaveLength(0);
    expect(H.state.rpcCalls).toHaveLength(0);
  });
});
