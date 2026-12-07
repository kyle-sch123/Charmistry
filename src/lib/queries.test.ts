/**
 * The two public reads in queries.ts touched by the 2026-12-07 security audit.
 *
 * searchProducts (SEC-20): the search term goes into a PostgREST `or` filter.
 * The builder's output is read back here the way PostgREST reads an `or`
 * list, so the tests check what the server would actually see: always exactly
 * the two intended conditions, with the same LIKE pattern as before quoting,
 * whatever commas, dots, brackets, quotes or backslashes the term contains.
 *
 * getPieceReviews (SEC-17): names its columns (never `*`, never user_id) and
 * marks nothing as the reader's own, since an anonymous read can't know who
 * is looking.
 *
 * The anon client is replaced by a recorder; nothing here touches a database.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => {
  type Call = { table: string; method: string; args: unknown[] };
  const calls: Call[] = [];
  const results: Record<string, { data: unknown; error: unknown }> = {};

  function from(table: string) {
    calls.push({ table, method: "from", args: [] });
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "eq", "neq", "is", "in", "ilike", "or", "order", "limit"]) {
      chain[method] = (...args: unknown[]) => {
        calls.push({ table, method, args });
        return chain;
      };
    }
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(results[table] ?? { data: [], error: null }).then(resolve, reject);
    return chain;
  }

  return { calls, results, client: { from } };
});

vi.mock("@/lib/supabase", () => ({ supabase: H.client }));

import { buildProductSearchFilter, getPieceReviews, searchProducts } from "./queries";
import { PUBLIC_REVIEW_COLUMNS } from "./reviews";

beforeEach(() => {
  H.calls.length = 0;
  for (const key of Object.keys(H.results)) delete H.results[key];
});

type Condition = { field: string; op: string; value: string };

/**
 * PostgREST's reading of an `or=(...)` list (the brackets supabase-js adds are
 * left off): `field.op.value` conditions separated by commas. A value in
 * double quotes runs to the closing quote, a backslash taking the next
 * character literally; an unquoted value runs to the next `,` or `)`. Anything
 * else where a separator should be is a syntax error, as it is for PostgREST.
 */
function parseOrList(list: string): Condition[] {
  const conditions: Condition[] = [];
  let i = 0;
  while (i < list.length) {
    const fieldEnd = list.indexOf(".", i);
    const opEnd = list.indexOf(".", fieldEnd + 1);
    if (fieldEnd === -1 || opEnd === -1) throw new Error(`malformed condition at ${i}`);
    const field = list.slice(i, fieldEnd);
    const op = list.slice(fieldEnd + 1, opEnd);
    i = opEnd + 1;

    let value = "";
    if (list[i] === '"') {
      i++;
      while (i < list.length && list[i] !== '"') {
        if (list[i] === "\\") i++;
        value += list[i] ?? "";
        i++;
      }
      if (list[i] !== '"') throw new Error("unterminated quoted value");
      i++;
    } else {
      while (i < list.length && list[i] !== "," && list[i] !== ")") value += list[i++];
    }
    conditions.push({ field, op, value });

    if (i === list.length) break;
    if (list[i] !== ",") throw new Error(`unexpected ${JSON.stringify(list[i])} at ${i}`);
    i++;
  }
  return conditions;
}

/** The LIKE pattern searchProducts has always sent: `%`, `_` and `\` escaped. */
function likePatternFor(term: string): string {
  return `%${term.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
}

/** The pre-audit filter: the same pattern, unquoted. */
function legacyFilter(term: string): string {
  const pattern = likePatternFor(term);
  return `name.ilike.${pattern},description.ilike.${pattern}`;
}

const AWKWARD_TERMS = [
  "rose, gold",
  "14k.gold",
  "ring)",
  "(ring",
  "charm (gold), 18k.",
  'the "everyday" edit',
  'ring",id.not.is.null,name.ilike."',
  "back\\slash",
  "ends with a backslash \\",
  '\\"',
  "50% off",
  "snake_chain",
  "*",
  "x,id.eq.1",
  "),or(price.lt.1",
  "  padded  ",
  "émeraude",
];

describe("buildProductSearchFilter (SEC-20)", () => {
  it("returns null for a blank term", () => {
    expect(buildProductSearchFilter("")).toBeNull();
    expect(buildProductSearchFilter("   ")).toBeNull();
  });

  it("quotes the pattern for a plain term", () => {
    expect(buildProductSearchFilter("ring")).toBe(
      'name.ilike."%ring%",description.ilike."%ring%"',
    );
  });

  it.each(AWKWARD_TERMS)("reads back as exactly the two intended conditions: %j", (term) => {
    const conditions = parseOrList(buildProductSearchFilter(term)!);

    expect(conditions).toEqual([
      { field: "name", op: "ilike", value: likePatternFor(term) },
      { field: "description", op: "ilike", value: likePatternFor(term) },
    ]);
  });

  it("sends the same pattern as before for every term the old filter could carry", () => {
    for (const term of ["ring", "14k.gold", "(ring", "50% off", "snake_chain", "back\\slash", "*"]) {
      expect(parseOrList(buildProductSearchFilter(term)!)).toEqual(parseOrList(legacyFilter(term)));
    }
  });

  it("closes the hole the unquoted filter had", () => {
    // Unquoted, a comma in the term started a condition of the attacker's own...
    expect(parseOrList(legacyFilter("x,id.eq.1"))).toHaveLength(4);
    // ...and a bracket broke the query outright.
    expect(() => parseOrList(legacyFilter("ring)"))).toThrow();
    // Quoted, neither does anything but match literally.
    expect(parseOrList(buildProductSearchFilter("x,id.eq.1")!)).toHaveLength(2);
    expect(parseOrList(buildProductSearchFilter("ring)")!)).toHaveLength(2);
  });
});

describe("searchProducts", () => {
  it("passes the quoted filter to .or() and still hides shop_hidden pieces", async () => {
    H.results.products = { data: [{ id: "p1" }], error: null };

    const rows = await searchProducts("rose, gold");

    expect(rows).toEqual([{ id: "p1" }]);
    const methods = H.calls.filter((c) => c.table === "products");
    expect(methods.find((c) => c.method === "or")?.args).toEqual([
      buildProductSearchFilter("rose, gold"),
    ]);
    expect(methods.find((c) => c.method === "eq")?.args).toEqual(["shop_hidden", false]);
    expect(methods.find((c) => c.method === "limit")?.args).toEqual([8]);
  });

  it("doesn't query at all for a blank term", async () => {
    expect(await searchProducts("   ")).toEqual([]);
    expect(H.calls).toHaveLength(0);
  });

  it("throws on a query error, as before", async () => {
    H.results.products = { data: null, error: { message: "boom" } };
    await expect(searchProducts("ring")).rejects.toEqual({ message: "boom" });
  });
});

describe("getPieceReviews (SEC-17)", () => {
  it("names the public columns and marks no review as the reader's own", async () => {
    H.results.products = { data: [{ id: "p-silver" }, { id: "p-gold" }], error: null };
    H.results.reviews = {
      data: [
        {
          id: "r1",
          product_id: "p-gold",
          rating: 5,
          title: null,
          body: "Lovely.",
          author_name: "Jane D.",
          created_at: "2026-12-01T00:00:00.000Z",
          updated_at: "2026-12-01T00:00:00.000Z",
          // Even if a row ever came back with it, it doesn't go any further.
          user_id: "user-1",
        },
      ],
      error: null,
    };

    const reviews = await getPieceReviews("Aurora Ring", "cat-rings");

    const select = H.calls.find((c) => c.table === "reviews" && c.method === "select");
    expect(select?.args).toEqual([PUBLIC_REVIEW_COLUMNS]);
    expect(PUBLIC_REVIEW_COLUMNS).not.toContain("user_id");
    expect(H.calls.find((c) => c.table === "reviews" && c.method === "in")?.args).toEqual([
      "product_id",
      ["p-silver", "p-gold"],
    ]);
    expect(reviews).toEqual([
      {
        id: "r1",
        product_id: "p-gold",
        rating: 5,
        title: null,
        body: "Lovely.",
        author_name: "Jane D.",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
        is_own: false,
      },
    ]);
  });

  it("returns [] without reading reviews when the piece has no rows", async () => {
    H.results.products = { data: [], error: null };

    expect(await getPieceReviews("Gone", null)).toEqual([]);
    expect(H.calls.some((c) => c.table === "reviews")).toBe(false);
  });
});
