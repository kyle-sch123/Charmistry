import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => {
  const ORDER = "c1111111-1111-4111-8111-111111111111";
  const state = {
    // What the guarded pending -> cancelled update returns.
    updateResult: { data: [] as { id: string }[] | null, error: null as unknown },
    updates: [] as { values: Record<string, unknown>; filters: [string, unknown][] }[],
    rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
  };
  const client = {
    from(table: string) {
      if (table !== "orders") throw new Error(`unexpected table ${table}`);
      return {
        update(values: Record<string, unknown>) {
          const filters: [string, unknown][] = [];
          state.updates.push({ values, filters });
          const chain = {
            eq(column: string, value: unknown) {
              filters.push([column, value]);
              return chain;
            },
            select: async () => state.updateResult,
          };
          return chain;
        },
      };
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ name, args });
      return { data: true, error: null };
    },
  };
  return { ORDER, state, client };
});

vi.mock("@/lib/supabase-server", () => ({ createServerSupabase: () => H.client }));

import { POST } from "./route";

async function cancel(body: unknown) {
  const res = await POST(
    new Request("http://localhost:3000/api/checkout/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  H.state.updateResult = { data: [], error: null };
  H.state.updates = [];
  H.state.rpcCalls = [];
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("POST /api/checkout/cancel", () => {
  it("cancels only a pending order, and gives its discount use back (SEC-08)", async () => {
    H.state.updateResult = { data: [{ id: H.ORDER }], error: null };
    expect(await cancel({ orderId: H.ORDER })).toEqual({ status: 200, body: { ok: true } });
    expect(H.state.updates).toEqual([
      {
        values: { status: "cancelled" },
        filters: [
          ["id", H.ORDER],
          ["status", "pending"],
        ],
      },
    ]);
    expect(H.state.rpcCalls).toEqual([
      { name: "release_order_discount", args: { p_order_id: H.ORDER } },
    ]);
  });

  it("releases nothing when the order wasn't pending (paid, failed, already cancelled)", async () => {
    H.state.updateResult = { data: [], error: null };
    expect(await cancel({ orderId: H.ORDER })).toEqual({ status: 200, body: { ok: true } });
    expect(H.state.rpcCalls).toHaveLength(0);
  });

  it("still answers 200, releasing nothing, when the update fails", async () => {
    H.state.updateResult = { data: null, error: { message: "db down" } };
    expect(await cancel({ orderId: H.ORDER })).toEqual({ status: 200, body: { ok: true } });
    expect(H.state.rpcCalls).toHaveLength(0);
  });

  it.each([{}, { orderId: "nope" }, "not json"])(
    "answers the same neutral 200 for junk (%j) without touching the database",
    async (junk) => {
      expect(await cancel(junk)).toEqual({ status: 200, body: { ok: true } });
      expect(H.state.updates).toHaveLength(0);
    },
  );
});
