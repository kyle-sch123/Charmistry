import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeDiscountAmount,
  normalizeCode,
  reclaimOrderDiscount,
  releaseOrderDiscount,
  releaseStaleDiscountUses,
  resolveDiscount,
} from "@/lib/discounts";
import type { DiscountCode } from "@/types";

function makeCode(overrides: Partial<DiscountCode>): DiscountCode {
  return {
    id: "d1",
    code: "SAVE",
    discount_type: "percentage",
    discount_value: 10,
    min_order_amount: 0,
    max_uses: null,
    uses_count: 0,
    expires_at: null,
    active: true,
    email: null,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("normalizeCode", () => {
  it("trims and uppercases", () => {
    expect(normalizeCode("  save10 ")).toBe("SAVE10");
  });
  it("returns an empty string for whitespace-only input", () => {
    expect(normalizeCode("   ")).toBe("");
  });
});

describe("computeDiscountAmount", () => {
  it("computes a percentage of the subtotal", () => {
    expect(computeDiscountAmount(makeCode({ discount_value: 10 }), 250)).toBe(25);
  });

  it("returns the flat value for fixed-type codes", () => {
    const code = makeCode({ discount_type: "fixed", discount_value: 50 });
    expect(computeDiscountAmount(code, 250)).toBe(50);
  });

  it("never exceeds the subtotal", () => {
    const code = makeCode({ discount_type: "fixed", discount_value: 500 });
    expect(computeDiscountAmount(code, 120)).toBe(120);
  });

  it("rounds to two decimals", () => {
    // 33.33 * 15% = 4.9995 -> 5.00
    expect(computeDiscountAmount(makeCode({ discount_value: 15 }), 33.33)).toBe(5);
  });
});

// A fake client covering the discount_codes lookup and the RPCs.
function fakeClient(opts: {
  code?: DiscountCode | null;
  rpc?: (name: string, args: Record<string, unknown>) => unknown;
}) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const client = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: opts.code ?? null, error: null }),
        }),
      }),
    }),
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return opts.rpc ? opts.rpc(name, args) : { data: null, error: null };
    },
  };
  return { client: client as unknown as SupabaseClient, calls };
}

describe("resolveDiscount with a use limit (SEC-08)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("never touches the release RPC while the code has uses left", async () => {
    const { client, calls } = fakeClient({ code: makeCode({ max_uses: 5, uses_count: 4 }) });
    const res = await resolveDiscount(client, "save", 200);
    expect(res).toMatchObject({ amount: 20 });
    expect(calls).toHaveLength(0);
  });

  it("frees uses held by stale unpaid orders before calling a code exhausted", async () => {
    const { client, calls } = fakeClient({
      code: makeCode({ id: "code-1", max_uses: 5, uses_count: 5 }),
      rpc: () => ({ data: 1, error: null }),
    });
    expect(await resolveDiscount(client, "save", 200)).toMatchObject({ amount: 20 });
    expect(calls).toEqual([
      { name: "release_stale_discount_uses", args: { p_code_id: "code-1" } },
    ]);
  });

  it.each([
    ["nothing to free", { data: 0, error: null }],
    ["the RPC errors", { data: null, error: { message: "missing" } }],
    ["the RPC answers junk", { data: "lots", error: null }],
  ])("stays exhausted when %s", async (_label, rpcResult) => {
    const { client } = fakeClient({
      code: makeCode({ max_uses: 5, uses_count: 5 }),
      rpc: () => rpcResult,
    });
    expect(await resolveDiscount(client, "save", 200)).toBe("max_uses_reached");
  });

  it("stays exhausted when freeing isn't enough", async () => {
    const { client } = fakeClient({
      code: makeCode({ max_uses: 5, uses_count: 8 }),
      rpc: () => ({ data: 2, error: null }),
    });
    expect(await resolveDiscount(client, "save", 200)).toBe("max_uses_reached");
  });

  it("stays exhausted when the RPC throws", async () => {
    const { client } = fakeClient({
      code: makeCode({ max_uses: 1, uses_count: 1 }),
      rpc: () => {
        throw new Error("network");
      },
    });
    expect(await resolveDiscount(client, "save", 200)).toBe("max_uses_reached");
  });
});

describe("discount release helpers (SEC-08)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("call their RPCs with the order or code id", async () => {
    const { client, calls } = fakeClient({ rpc: () => ({ data: 3, error: null }) });
    await releaseOrderDiscount(client, "order-1");
    await reclaimOrderDiscount(client, "order-1");
    expect(await releaseStaleDiscountUses(client, "code-1")).toBe(3);
    expect(calls).toEqual([
      { name: "release_order_discount", args: { p_order_id: "order-1" } },
      { name: "reclaim_order_discount", args: { p_order_id: "order-1" } },
      { name: "release_stale_discount_uses", args: { p_code_id: "code-1" } },
    ]);
  });

  it("never throw, whatever the RPC does", async () => {
    const failing = fakeClient({ rpc: () => ({ data: null, error: { message: "boom" } }) });
    const throwing = fakeClient({
      rpc: () => {
        throw new Error("network");
      },
    });
    for (const { client } of [failing, throwing]) {
      await expect(releaseOrderDiscount(client, "o")).resolves.toBeUndefined();
      await expect(reclaimOrderDiscount(client, "o")).resolves.toBeUndefined();
      await expect(releaseStaleDiscountUses(client, "c")).resolves.toBe(0);
    }
  });
});
