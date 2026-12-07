/**
 * GET /api/cart/suggestions — hidden pieces (products.shop_hidden) are never
 * suggested, as on /api/bestsellers (security audit SEC-22), while the bag
 * exclusion keeps working exactly as before: a hidden variant in the bag still
 * excludes its whole piece.
 *
 * The service-role client is replaced by a stub that returns the rows in the
 * order the query asked for (best sellers first) and records the query.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => {
  const state = {
    rows: [] as Record<string, unknown>[],
    error: null as { message: string } | null,
    calls: [] as { method: string; args: unknown[] }[],
  };
  const client = {
    from(table: string) {
      state.calls.push({ method: "from", args: [table] });
      const query: Record<string, unknown> = {};
      for (const method of ["select", "eq", "gt", "order", "limit"]) {
        query[method] = (...args: unknown[]) => {
          state.calls.push({ method, args });
          return query;
        };
      }
      query.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(
          state.error ? { data: null, error: state.error } : { data: state.rows, error: null },
        ).then(resolve, reject);
      return query;
    },
  };
  return { state, client };
});

vi.mock("@/lib/supabase-server", () => ({ createServerSupabase: () => H.client }));

import { GET } from "./route";

function product(slug: string, name: string, over: Record<string, unknown> = {}) {
  return {
    id: `id-${slug}`,
    name,
    slug,
    category_id: "cat-1",
    shop_featured: false,
    shop_hidden: false,
    categories: { name: "Rings", slug: "rings" },
    ...over,
  };
}

async function suggestions(exclude?: string[]) {
  const url = new URL("http://test.local/api/cart/suggestions");
  if (exclude) url.searchParams.set("exclude", exclude.join(","));
  const res = await GET(new Request(url));
  const json = (await res.json()) as { products?: Record<string, unknown>[] };
  return { status: res.status, slugs: (json.products ?? []).map((p) => p.slug), json };
}

beforeEach(() => {
  H.state.rows = [];
  H.state.error = null;
  H.state.calls = [];
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/cart/suggestions — hidden pieces (SEC-22)", () => {
  it("never suggests a hidden piece, however well it sells", async () => {
    H.state.rows = [
      product("secret-ring", "Secret Ring", { shop_hidden: true }),
      product("aurora-ring", "Aurora Ring"),
      product("nova-pendant", "Nova Pendant"),
    ];

    expect((await suggestions()).slugs).toEqual(["aurora-ring", "nova-pendant"]);
  });

  it("treats a missing flag as hidden, as the shop's shop_hidden = false filter does", async () => {
    H.state.rows = [
      product("unknown-ring", "Unknown Ring", { shop_hidden: null }),
      product("aurora-ring", "Aurora Ring"),
    ];

    expect((await suggestions()).slugs).toEqual(["aurora-ring"]);
  });

  it("shows a piece with one hidden metal by its visible one", async () => {
    H.state.rows = [
      product("aurora-ring-gold", "Aurora Ring", { metal: "gold", shop_hidden: true, shop_featured: true }),
      product("aurora-ring-silver", "Aurora Ring", { metal: "silver" }),
    ];

    expect((await suggestions()).slugs).toEqual(["aurora-ring-silver"]);
  });

  it("still excludes the whole piece when the bag holds its hidden variant", async () => {
    H.state.rows = [
      product("aurora-ring-gold", "Aurora Ring", { metal: "gold", shop_hidden: true }),
      product("aurora-ring-silver", "Aurora Ring", { metal: "silver" }),
      product("nova-pendant", "Nova Pendant"),
    ];

    expect((await suggestions(["aurora-ring-gold"])).slugs).toEqual(["nova-pendant"]);
  });

  it("keeps the response shape: the flag is read but never returned", async () => {
    H.state.rows = [product("aurora-ring", "Aurora Ring")];

    const { json } = await suggestions();

    expect(json.products?.[0]).not.toHaveProperty("shop_hidden");
    expect(json.products?.[0]).toMatchObject({ slug: "aurora-ring", categories: { name: "Rings", slug: "rings" } });
    const select = H.state.calls.find((c) => c.method === "select");
    expect(String(select?.args[0])).toContain("shop_hidden");
  });
});

describe("GET /api/cart/suggestions — unchanged behaviour", () => {
  it("still returns at most three pieces, best sellers first, one per piece", async () => {
    H.state.rows = [
      product("a-gold", "A", { metal: "gold" }),
      product("a-silver", "A", { metal: "silver" }),
      product("b", "B"),
      product("c", "C"),
      product("d", "D"),
    ];

    expect((await suggestions()).slugs).toEqual(["a-gold", "b", "c"]);
  });

  it("still excludes a visible piece in the bag, by piece rather than slug", async () => {
    H.state.rows = [
      product("a-gold", "A", { metal: "gold" }),
      product("a-silver", "A", { metal: "silver" }),
      product("b", "B"),
    ];

    expect((await suggestions(["a-silver"])).slugs).toEqual(["b"]);
  });

  it("still answers 500 when the query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    H.state.error = { message: "boom" };

    const { status, json } = await suggestions();

    expect(status).toBe(500);
    expect(json).toEqual({ error: "failed_to_load" });
  });
});
