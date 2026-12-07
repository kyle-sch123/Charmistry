/**
 * Route-level tests for /api/reviews: POST, DELETE and GET.
 *
 * There is no purchase gate and no sign-in gate: ANYONE may review any piece.
 * Both are deliberate policy choices that are easy to "helpfully" reintroduce,
 * so the blocks below pin them down from several angles — including the ways a
 * guest review must NOT behave like an account's (no update-in-place, no
 * Klaviyo reward, no reachability from someone else's DELETE).
 *
 * The second block covers the profile/guest-order claim the route still runs.
 * It no longer decides whether a review is accepted — it exists so the author
 * name has a profile row to snapshot — but it does still attach matching guest
 * orders, and these tests hold that behaviour steady.
 *
 * These are integration-style: a small in-memory fake Supabase stands in for
 * the service-role client and is SHARED between the route and the *real*
 * ensureProfileAndClaimOrders (both resolve createServerSupabase from the same
 * mocked module), so the claim genuinely flips orders.user_id rather than a spy
 * being called.
 *
 * The fake implements only the query shapes these two modules use (select /
 * insert / update / upsert with eq / is / in / ilike / limit / maybeSingle /
 * single, plus an order_items→orders!inner join).
 *
 * Like PostgREST, it returns only the columns a query named (an embed keeps
 * the related object the fixture carries), so a column the route forgot to
 * select is missing here exactly as in production. Upserts honour composite
 * conflict keys, and with ignoreDuplicates plus .select() return only the rows
 * actually inserted (ON CONFLICT DO NOTHING ... RETURNING). Every select is
 * logged so the tests can pin that no reviews query uses `*` (SEC-17), and
 * H.errors makes one table fail, for the fail-safe paths.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// --- In-memory fake Supabase (shared via vi.hoisted so the mock factory and
// --- the test body reference the exact same db + auth state) ----------------
const H = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  type Filter = ["eq" | "is" | "in" | "ilike", string, unknown];

  const db: Record<string, Row[]> = {
    products: [],
    orders: [],
    order_items: [],
    profiles: [],
    reviews: [],
    review_reward_events: [],
  };
  const ctx: { user: Row | null } = { user: null };
  // Per-table failure: an { code, message } object comes back as the query's
  // error; an Error instance makes the query reject outright.
  const errors: Record<string, Row | Error | undefined> = {};
  const selects: { table: string; cols: string }[] = [];
  let idSeq = 0;

  /** Top-level comma split of a select list; commas inside an embed's (...) don't count. */
  function columnsOf(cols: string): string[] {
    const out: string[] = [];
    let depth = 0;
    let current = "";
    for (const ch of cols) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) {
        out.push(current);
        current = "";
        continue;
      }
      current += ch;
    }
    out.push(current);
    return out.map((c) => c.trim()).filter(Boolean);
  }

  /** The row as PostgREST would return it for this select list. */
  function project(row: Row, cols: string): Row {
    const names = columnsOf(cols);
    if (names.includes("*")) return { ...row };
    const out: Row = {};
    for (const name of names) {
      // `categories(name)` / `orders!inner(...)` come back under the embed's name.
      const key = name.split("(")[0].split("!")[0].trim();
      if (key in row) out[key] = row[key];
    }
    return out;
  }

  function matches(row: Row, [op, col, val]: Filter): boolean {
    const v = row[col];
    if (op === "eq") return v === val;
    if (op === "is") return val === null ? v === null || v === undefined : v === val;
    if (op === "in") return (val as unknown[]).includes(v);
    if (op === "ilike") {
      const pattern =
        "^" +
        String(val)
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/%/g, ".*") +
        "$";
      return typeof v === "string" && new RegExp(pattern, "i").test(v);
    }
    return false;
  }

  const stamp = "2026-07-21T00:00:00.000Z";

  class Query {
    private op: "select" | "insert" | "update" | "upsert" | "delete" =
      "select";
    private cols = "*";
    private filters: Filter[] = [];
    private isSingle = false;
    private isMaybe = false;
    private limitN: number | null = null;
    private values: Row | null = null;
    private rows: Row[] | null = null;
    private upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
    // .select() chained after a write: return the written rows, projected.
    private returning = false;

    constructor(private table: string) {}

    select(cols: string) {
      this.cols = cols;
      selects.push({ table: this.table, cols });
      if (this.op !== "select") this.returning = true;
      return this;
    }
    eq(col: string, val: unknown) {
      this.filters.push(["eq", col, val]);
      return this;
    }
    is(col: string, val: unknown) {
      this.filters.push(["is", col, val]);
      return this;
    }
    in(col: string, vals: unknown[]) {
      this.filters.push(["in", col, vals]);
      return this;
    }
    ilike(col: string, val: unknown) {
      this.filters.push(["ilike", col, val]);
      return this;
    }
    order() {
      return this;
    }
    returns() {
      return this;
    }
    limit(n: number) {
      this.limitN = n;
      return this;
    }
    update(values: Row) {
      this.op = "update";
      this.values = values;
      return this;
    }
    insert(rows: Row | Row[]) {
      this.op = "insert";
      this.rows = Array.isArray(rows) ? rows : [rows];
      return this;
    }
    delete() {
      this.op = "delete";
      return this;
    }
    upsert(rows: Row | Row[], opts: Query["upsertOpts"]) {
      this.op = "upsert";
      this.rows = Array.isArray(rows) ? rows : [rows];
      this.upsertOpts = opts ?? {};
      return this;
    }
    maybeSingle() {
      this.isMaybe = true;
      return this.run();
    }
    single() {
      this.isSingle = true;
      return this.run();
    }
    // Thenable: `await query` (no explicit terminal) resolves here.
    then<T>(res: (v: { data: unknown; error: unknown }) => T, rej?: (e: unknown) => T) {
      return this.run().then(res, rej);
    }

    private base(): Row[] {
      return db[this.table] ?? (db[this.table] = []);
    }

    private async run(): Promise<{ data: unknown; error: unknown }> {
      const injected = errors[this.table];
      if (injected instanceof Error) throw injected;
      if (injected) return { data: null, error: injected };
      try {
        return { data: this.exec(), error: null };
      } catch (e) {
        return { data: null, error: { message: String(e) } };
      }
    }

    private exec(): unknown {
      if (this.op === "insert") {
        const inserted = this.rows!.map((r) => {
          const row: Row = {
            id: `${this.table}-${++idSeq}`,
            created_at: stamp,
            updated_at: stamp,
            ...r,
          };
          this.base().push(row);
          return this.returning ? project(row, this.cols) : { ...row };
        });
        return this.isSingle ? inserted[0] : inserted;
      }

      if (this.op === "upsert") {
        // onConflict may name several columns ("user_id,piece_key").
        const keys = (this.upsertOpts.onConflict ?? "id").split(",").map((k) => k.trim());
        const written: Row[] = [];
        for (const r of this.rows!) {
          const existing = this.base().find((x) => keys.every((k) => x[k] === r[k]));
          if (existing) {
            if (!this.upsertOpts.ignoreDuplicates) {
              Object.assign(existing, r);
              written.push(existing);
            }
          } else {
            const row: Row = { created_at: stamp, updated_at: stamp, ...r };
            this.base().push(row);
            written.push(row);
          }
        }
        return this.returning ? written.map((row) => project(row, this.cols)) : null;
      }

      if (this.op === "delete") {
        const rows = this.base();
        const doomed = rows.filter((row) =>
          this.filters.every((f) => matches(row, f)),
        );
        db[this.table] = rows.filter((row) => !doomed.includes(row));
        const out = doomed.map((r) => (this.returning ? project(r, this.cols) : { ...r }));
        if (this.isSingle) return out[0];
        if (this.isMaybe) return out[0] ?? null;
        return out;
      }

      if (this.op === "update") {
        const targets = this.base().filter((row) =>
          this.filters.every((f) => matches(row, f)),
        );
        for (const row of targets) Object.assign(row, this.values);
        const out = targets.map((r) => (this.returning ? project(r, this.cols) : { ...r }));
        if (this.isSingle) return out[0];
        if (this.isMaybe) return out[0] ?? null;
        return out;
      }

      // select
      let rows: Row[];
      if (this.cols.includes("orders!inner")) {
        // order_items joined to their order, inner-join semantics.
        const baseFilters = this.filters.filter((f) => !f[1].startsWith("orders."));
        const joinFilters = this.filters
          .filter((f) => f[1].startsWith("orders."))
          .map((f) => [f[0], f[1].slice("orders.".length), f[2]] as Filter);
        rows = this.base()
          .filter((item) => {
            if (!baseFilters.every((f) => matches(item, f))) return false;
            const order = (db.orders ?? []).find((o) => o.id === item.order_id);
            return !!order && joinFilters.every((f) => matches(order, f));
          })
          .map((item) => ({ id: item.id }));
      } else {
        rows = this.base()
          .filter((row) => this.filters.every((f) => matches(row, f)))
          .map((r) => project(r, this.cols));
      }
      if (this.limitN != null) rows = rows.slice(0, this.limitN);
      if (this.isSingle) return rows[0];
      if (this.isMaybe) return rows[0] ?? null;
      return rows;
    }
  }

  return {
    db,
    ctx,
    errors,
    selects,
    reset() {
      for (const k of Object.keys(db)) db[k] = [];
      for (const k of Object.keys(errors)) delete errors[k];
      selects.length = 0;
      ctx.user = null;
      idSeq = 0;
    },
    makeClient: () => ({ from: (t: string) => new Query(t) }),
  };
});

vi.mock("@/lib/supabase-server", () => ({
  createServerSupabase: () => H.makeClient(),
}));
vi.mock("@/lib/auth/server", () => ({
  getVerifiedUser: async () => H.ctx.user,
}));

// The real rate limiter runs; this stands in for the Workers runtime it reads
// its bindings from. env null = not on Workers, so the limiter allows all.
const CF = vi.hoisted(() => ({ env: null as Record<string, unknown> | null }));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (!CF.env) throw new Error("not running on Workers");
    return { env: CF.env };
  },
}));

// Klaviyo is stubbed: capture the "Submitted Review" call without hitting the
// network, and toggle isKlaviyoConfigured() per test.
const KLAVIYO = vi.hoisted(() => ({
  track: vi.fn<(...args: unknown[]) => Promise<void>>(),
  configured: true,
}));
vi.mock("@/lib/klaviyo", () => ({
  trackKlaviyoEvent: (...args: unknown[]) => KLAVIYO.track(...args),
  isKlaviyoConfigured: () => KLAVIYO.configured,
}));

// Imported AFTER the mocks are declared. account.ts is NOT mocked — it runs for
// real against the same fake db, which is the whole point.
import { DELETE, GET, POST } from "./route";

// --- Fixtures ---------------------------------------------------------------
// Two metal variants of one logical piece + a decoy from another piece.
const PIECE = { name: "Aurora Ring", category_id: "cat-rings" };
const SILVER = "11111111-1111-1111-1111-111111111111";
const GOLD = "22222222-2222-2222-2222-222222222222";
const DECOY = "33333333-3333-3333-3333-333333333333";

function seedCatalogue() {
  H.db.products.push(
    { id: SILVER, ...PIECE, slug: "aurora-ring-silver", categories: { name: "Rings" } },
    { id: GOLD, ...PIECE, slug: "aurora-ring-gold", categories: { name: "Rings" } },
    { id: DECOY, name: "Nova Pendant", category_id: "cat-pendants", slug: "nova-pendant" },
  );
}

function seedProfile(id: string, first = "Jane", last = "Doe") {
  H.db.profiles.push({ id, first_name: first, last_name: last });
}

function seedGuestOrder(opts: {
  email: string;
  status?: string;
  userId?: string | null;
  productId?: string;
}) {
  const orderId = `order-${H.db.orders.length + 1}`;
  H.db.orders.push({
    id: orderId,
    email: opts.email,
    status: opts.status ?? "paid",
    user_id: opts.userId ?? null,
  });
  H.db.order_items.push({
    id: `item-${H.db.order_items.length + 1}`,
    order_id: orderId,
    product_id: opts.productId ?? SILVER,
  });
  return orderId;
}

function signIn(opts: {
  id?: string;
  email: string;
  verified?: boolean;
}) {
  H.ctx.user = {
    id: opts.id ?? "user-1",
    email: opts.email,
    email_confirmed_at:
      opts.verified === false ? null : "2026-07-20T00:00:00.000Z",
  };
}

async function postReview(body: unknown, headers: Record<string, string> = {}) {
  const req = new Request("http://test.local/api/reviews", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const res = await POST(req);
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, headers: res.headers, json };
}

async function getReviews(productId: string) {
  const res = await GET(
    new Request(`http://test.local/api/reviews?productId=${productId}`),
  );
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, headers: res.headers, json };
}

const VALID = { rating: 5, title: "Beautiful", body: "Wear it every day." };

async function deleteReview(productId: string) {
  const res = await DELETE(
    new Request(`http://localhost/api/reviews?productId=${productId}`, {
      method: "DELETE",
    }),
  );
  return { status: res.status, json: await res.json().catch(() => null) };
}

beforeEach(() => {
  H.reset();
  seedCatalogue();
  KLAVIYO.track.mockClear();
  KLAVIYO.configured = true;
  CF.env = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DELETE /api/reviews", () => {
  it("removes the caller's own review and rewrites the piece aggregate", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    await postReview({ productId: GOLD, ...VALID });
    expect(H.db.reviews).toHaveLength(1);

    // Deleting from the SILVER page must still find the review left on GOLD —
    // one review spans the whole piece.
    const { status, json } = await deleteReview(SILVER);

    expect(status).toBe(200);
    expect((json?.deleted as string[]).length).toBe(1);
    expect(H.db.reviews).toHaveLength(0);

    // The cache has to fall back to "no reviews" across every variant, or the
    // PDP header and shop cards keep advertising a rating nobody left.
    const silver = H.db.products.find((p) => p.id === SILVER)!;
    const gold = H.db.products.find((p) => p.id === GOLD)!;
    expect(silver.review_count).toBe(0);
    expect(gold.review_count).toBe(0);
    expect(silver.rating).toBeNull();
  });

  it("never touches someone else's review of the same piece", async () => {
    // Two reviewers on one piece; user-1 deletes. user-2's must survive, and
    // the aggregate must reflect the one that remains.
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    await postReview({ productId: SILVER, rating: 2, body: "Not for me." });

    seedProfile("user-2", "Sam", "K");
    signIn({ id: "user-2", email: "sam@x.com" });
    await postReview({ productId: SILVER, rating: 4, body: "Lovely." });
    expect(H.db.reviews).toHaveLength(2);

    signIn({ id: "user-1", email: "jane@x.com" });
    const { status } = await deleteReview(SILVER);

    expect(status).toBe(200);
    expect(H.db.reviews).toHaveLength(1);
    expect(H.db.reviews[0].user_id).toBe("user-2");

    const silver = H.db.products.find((p) => p.id === SILVER)!;
    expect(silver.review_count).toBe(1);
    expect(silver.rating).toBe(4);
  });

  it("404s when the caller has no review to delete", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status, json } = await deleteReview(SILVER);

    expect(status).toBe(404);
    expect(json?.error).toBe("review_not_found");
  });

  it("404s rather than deleting when another shopper reviewed but the caller did not", async () => {
    seedProfile("user-2", "Sam", "K");
    signIn({ id: "user-2", email: "sam@x.com" });
    await postReview({ productId: SILVER, ...VALID });

    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    const { status, json } = await deleteReview(SILVER);

    expect(status).toBe(404);
    expect(json?.error).toBe("review_not_found");
    expect(H.db.reviews).toHaveLength(1);
  });

  it("requires a signed-in session", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    await postReview({ productId: SILVER, ...VALID });

    H.ctx.user = null;
    const { status, json } = await deleteReview(SILVER);

    expect(status).toBe(401);
    expect(json?.error).toBe("unauthorised");
    expect(H.db.reviews).toHaveLength(1);
  });

  it("never removes a guest review, not even the caller's own", async () => {
    // A guest review has no user_id, so the user_id-scoped delete cannot reach
    // it. That is the trade for not needing an account: nobody can delete an
    // anonymous review through this endpoint — including whoever wrote it.
    H.ctx.user = null;
    await postReview({ productId: SILVER, rating: 5, body: "Lovely.", name: "Jo" });

    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    await postReview({ productId: SILVER, rating: 2, body: "Not for me." });
    expect(H.db.reviews).toHaveLength(2);

    const { status, json } = await deleteReview(SILVER);

    expect(status).toBe(200);
    expect((json?.deleted as string[]).length).toBe(1);
    expect(H.db.reviews).toHaveLength(1);
    expect(H.db.reviews[0].author_name).toBe("Jo");

    // ...and the aggregate settles on the guest review that remains.
    const silver = H.db.products.find((p) => p.id === SILVER)!;
    expect(silver.review_count).toBe(1);
    expect(silver.rating).toBe(5);
  });

  it("rejects a malformed productId", async () => {
    signIn({ id: "user-1", email: "jane@x.com" });
    const { status } = await deleteReview("not-a-uuid");
    expect(status).toBe(400);
  });
});

describe("POST /api/reviews — no purchase gate", () => {
  it("accepts a signed-in shopper who has never ordered anything", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" }); // no orders at all

    const { status, json } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    const review = json?.review as Record<string, unknown>;
    expect(review.is_own).toBe(true);
    expect(review).not.toHaveProperty("user_id");
    expect(review.author_name).toBe("Jane D.");
    expect(H.db.reviews).toHaveLength(1);
    expect(H.db.reviews[0].user_id).toBe("user-1");
  });

  it("accepts a shopper who only ever bought a different piece", async () => {
    // A paid order exists but for a DIFFERENT piece (decoy), plus an unrelated
    // person's order for this piece. Neither is a reason to refuse.
    H.db.orders.push({ id: "o-other", email: "someone@else.com", status: "paid", user_id: "user-9" });
    H.db.order_items.push({ id: "i-other", order_id: "o-other", product_id: SILVER });
    seedGuestOrder({ email: "jane@x.com", userId: "user-1", productId: DECOY });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect(H.db.reviews).toHaveLength(1);
  });

  it("accepts a shopper whose only order for the piece is unpaid", async () => {
    seedGuestOrder({ email: "jane@x.com", userId: "user-1", status: "pending" });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
  });

  it("still writes the piece-wide aggregate cache for a non-buyer's review", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    await postReview({ productId: GOLD, rating: 4, body: "Lovely in person." });

    const silver = H.db.products.find((p) => p.id === SILVER)!;
    const gold = H.db.products.find((p) => p.id === GOLD)!;
    expect(silver.review_count).toBe(1);
    expect(gold.review_count).toBe(1);
    expect(silver.rating).toBe(4);
  });

  it("accepts a signed-out visitor — open to anyone, not just accounts", async () => {
    H.ctx.user = null;

    const { status, json } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect((json?.review as Record<string, unknown>).is_own).toBe(false);
    expect(H.db.reviews).toHaveLength(1);
    expect(H.db.reviews[0].user_id).toBeNull();
  });
});

describe("POST /api/reviews — guest reviews", () => {
  it("stores the typed name and a null user_id", async () => {
    H.ctx.user = null;

    const { status, json } = await postReview({
      productId: SILVER,
      rating: 4,
      body: "Prettier in person than in the photos.",
      name: "Thandi M.",
    });

    expect(status).toBe(201);
    const review = json?.review as Record<string, unknown>;
    expect(H.db.reviews[0].user_id).toBeNull();
    expect(review).not.toHaveProperty("user_id");
    expect(review.is_own).toBe(false);
    expect(review.author_name).toBe("Thandi M.");
    expect(review.rating).toBe(4);
  });

  it("posts as Anonymous when the name box is left blank", async () => {
    H.ctx.user = null;

    for (const name of [undefined, null, "", "   "]) {
      H.db.reviews = [];
      const { status, json } = await postReview({
        productId: SILVER,
        rating: 5,
        body: "Wear it daily.",
        name,
      });
      expect(status).toBe(201);
      expect((json?.review as Record<string, unknown>).author_name).toBe(
        "Anonymous",
      );
    }
  });

  it("normalises a messy name rather than storing it raw", async () => {
    H.ctx.user = null;

    const { json } = await postReview({
      productId: SILVER,
      rating: 5,
      body: "Lovely.",
      name: "  Bea   van  Niekerk  ",
    });

    expect((json?.review as Record<string, unknown>).author_name).toBe(
      "Bea van Niekerk",
    );
  });

  it("rejects an over-long name", async () => {
    H.ctx.user = null;

    const { status, json } = await postReview({
      productId: SILVER,
      rating: 5,
      body: "Lovely.",
      name: "a".repeat(200),
    });

    expect(status).toBe(400);
    expect(json?.error).toBe("name_too_long");
    expect(H.db.reviews).toHaveLength(0);
  });

  it("keeps every guest review — a second one never updates the first", async () => {
    // The one-per-piece rule is keyed to user_id. With no identity there is
    // nothing to key it to, so guests must INSERT every time; collapsing them
    // would mean one visitor silently overwriting another's review.
    H.ctx.user = null;

    const first = await postReview({
      productId: SILVER,
      rating: 5,
      body: "Gorgeous.",
      name: "Lerato",
    });
    const second = await postReview({
      productId: GOLD,
      rating: 3,
      body: "Nice but the clasp is fiddly.",
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(H.db.reviews).toHaveLength(2);
    expect(H.db.reviews.map((r) => r.author_name).sort()).toEqual([
      "Anonymous",
      "Lerato",
    ]);
  });

  it("counts guest reviews in the piece-wide aggregate cache", async () => {
    H.ctx.user = null;
    await postReview({ productId: SILVER, rating: 5, body: "Perfect." });
    await postReview({ productId: GOLD, rating: 3, body: "Just okay." });

    const silver = H.db.products.find((p) => p.id === SILVER)!;
    const gold = H.db.products.find((p) => p.id === GOLD)!;
    expect(silver.review_count).toBe(2);
    expect(gold.review_count).toBe(2);
    expect(silver.rating).toBe(4); // (5 + 3) / 2
  });

  it("never fires the Klaviyo reward for a guest", async () => {
    // The reward is a discount code emailed to an address. A guest's only
    // identity is an unverified display name, so issuing one would be free
    // money for anyone who can spell a POST.
    H.ctx.user = null;

    const { status } = await postReview({
      productId: SILVER,
      rating: 5,
      body: "Beautiful.",
      name: "Jo",
    });

    expect(status).toBe(201);
    expect(KLAVIYO.track).not.toHaveBeenCalled();
  });

  it("leaves guest reviews alone when an account reviews the same piece", async () => {
    H.ctx.user = null;
    await postReview({ productId: SILVER, rating: 4, body: "Lovely.", name: "Jo" });

    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    const { status } = await postReview({ productId: SILVER, rating: 2, body: "Not for me." });

    expect(status).toBe(201);
    expect(H.db.reviews).toHaveLength(2);
    const silver = H.db.products.find((p) => p.id === SILVER)!;
    expect(silver.review_count).toBe(2);
    expect(silver.rating).toBe(3); // (4 + 2) / 2
  });
});

describe("POST /api/reviews — the name box for accounts", () => {
  it("keeps the profile snapshot when an account leaves the name blank", async () => {
    // Pre-name-box behaviour, held steady: an account that ignores the new
    // field must not be renamed to Anonymous.
    seedProfile("user-1", "Emily", "Selman");
    signIn({ id: "user-1", email: "emily@x.com" });

    const { json } = await postReview({ productId: SILVER, ...VALID });

    expect((json?.review as Record<string, unknown>).author_name).toBe("Emily S.");
  });

  it("lets an account override the profile snapshot with a typed name", async () => {
    seedProfile("user-1", "Emily", "Selman");
    signIn({ id: "user-1", email: "emily@x.com" });

    const { json } = await postReview({
      productId: SILVER,
      ...VALID,
      name: "Em",
    });

    expect((json?.review as Record<string, unknown>).author_name).toBe("Em");
  });

  it("lets an account post anonymously by naming themselves so", async () => {
    seedProfile("user-1", "Emily", "Selman");
    signIn({ id: "user-1", email: "emily@x.com" });

    const { json } = await postReview({
      productId: SILVER,
      ...VALID,
      name: "Anonymous",
    });

    expect((json?.review as Record<string, unknown>).author_name).toBe("Anonymous");
  });
});

describe("POST /api/reviews — guest-order claiming", () => {
  it("claims an unattached guest order during the request", async () => {
    // Bought SILVER as a guest; account created afterwards; reviewing on the
    // GOLD variant page. Nothing has claimed the order yet (the OTP-path gap).
    const orderId = seedGuestOrder({ email: "jane@x.com", productId: SILVER });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status, json } = await postReview({ productId: GOLD, ...VALID });

    expect(status).toBe(201);
    const review = json?.review as Record<string, unknown>;
    expect(review.is_own).toBe(true);
    expect(H.db.reviews[0].user_id).toBe("user-1");
    expect(review.product_id).toBe(GOLD);
    expect(review.rating).toBe(5);
    expect(review.author_name).toBe("Jane D.");

    // The claim ran INSIDE the review request — the order is now attached.
    const order = H.db.orders.find((o) => o.id === orderId)!;
    expect(order.user_id).toBe("user-1");

    // Aggregate cache written across every variant of the piece.
    const silver = H.db.products.find((p) => p.id === SILVER)!;
    const gold = H.db.products.find((p) => p.id === GOLD)!;
    expect(silver.review_count).toBe(1);
    expect(gold.review_count).toBe(1);
    expect(silver.rating).toBe(5);

    // The reward event fired once, keyed by the buyer's email.
    expect(KLAVIYO.track).toHaveBeenCalledTimes(1);
    const [name, customer, props] = KLAVIYO.track.mock.calls[0] as unknown as [
      string,
      { email: string; first_name?: string | null },
      Record<string, unknown>,
    ];
    expect(name).toBe("Submitted Review");
    expect(customer.email).toBe("jane@x.com");
    expect(customer.first_name).toBe("Jane");
    expect(props.ProductName).toBe("Aurora Ring");
    expect(props.Rating).toBe(5);
    expect(props.$event_id).toBe(review.id);
    expect(props.ProductCategories).toEqual(["Rings"]);
  });

  it("matches the order email case-insensitively when claiming", async () => {
    seedGuestOrder({ email: "jane@x.com" });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "JANE@X.com" });

    const { status } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect(H.db.orders[0].user_id).toBe("user-1");
  });

  it("does NOT over-claim a plus-aliased / differently-spelled email", async () => {
    // Deliberate design: claiming is an exact match, not canonicalised. The
    // review is still accepted — claiming has nothing to do with that any more.
    seedGuestOrder({ email: "jane@x.com" });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane+shop@x.com" });

    const { status } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect(H.db.orders[0].user_id).toBeNull(); // never attached
  });

  it("claims regardless of order status", async () => {
    const orderId = seedGuestOrder({ email: "jane@x.com", status: "pending" });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect(H.db.orders.find((o) => o.id === orderId)!.user_id).toBe("user-1");
  });

  it("does not claim when the user's email is unverified", async () => {
    seedGuestOrder({ email: "jane@x.com" });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com", verified: false });

    const { status } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect(H.db.orders[0].user_id).toBeNull();
  });
});

describe("POST /api/reviews — existing behaviour still holds", () => {
  it("accepts an already-attached order (Google / magic-link path) unchanged", async () => {
    seedGuestOrder({ email: "jane@x.com", userId: "user-1" });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status, json } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect((json?.review as Record<string, unknown>).is_own).toBe(true);
    expect(H.db.reviews[0].user_id).toBe("user-1");
  });

  it("updates the existing review instead of duplicating across variants", async () => {
    seedGuestOrder({ email: "jane@x.com", productId: SILVER });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const first = await postReview({ productId: GOLD, rating: 5, body: "Love it." });
    expect(first.status).toBe(201);

    // Same piece, different variant, second submission → update, not insert.
    const second = await postReview({ productId: SILVER, rating: 3, body: "On reflection, okay." });
    expect(second.status).toBe(200);

    expect(H.db.reviews).toHaveLength(1);
    expect(H.db.reviews[0].rating).toBe(3);

    const silver = H.db.products.find((p) => p.id === SILVER)!;
    expect(silver.review_count).toBe(1);
    expect(silver.rating).toBe(3);

    // The reward fires on the create only — the edit must not re-trigger it.
    expect(KLAVIYO.track).toHaveBeenCalledTimes(1);
  });

  it("returns 400 for a malformed productId", async () => {
    signIn({ id: "user-1", email: "jane@x.com" });
    const { status } = await postReview({ productId: "not-a-uuid", ...VALID });
    expect(status).toBe(400);
  });

  it("returns 400 for an invalid rating", async () => {
    seedGuestOrder({ email: "jane@x.com" });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    const { status, json } = await postReview({ productId: SILVER, rating: 9, body: "x" });
    expect(status).toBe(400);
    expect(json?.error).toBe("invalid_rating");
  });

  it("returns 404 for an unknown product", async () => {
    signIn({ id: "user-1", email: "jane@x.com" });
    const { status, json } = await postReview({
      productId: "44444444-4444-4444-4444-444444444444",
      ...VALID,
    });
    expect(status).toBe(404);
    expect(json?.error).toBe("product_not_found");
  });
});

describe("POST /api/reviews — Klaviyo 'Submitted Review' event", () => {
  it("fires for a first-time reviewer who never bought the piece", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" }); // no order at all

    const { status } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect(KLAVIYO.track).toHaveBeenCalledTimes(1);
  });

  it("does not fire when the request never reaches a saved review", async () => {
    // A rejected submission must not reward anyone. (Signing out is no longer
    // a rejection — that path is covered in the guest block, where the review
    // saves but the reward still must not fire.)
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status } = await postReview({ productId: SILVER, rating: 9, body: "x" });

    expect(status).toBe(400);
    expect(H.db.reviews).toHaveLength(0);
    expect(KLAVIYO.track).not.toHaveBeenCalled();
  });

  it("still saves the review (201) when Klaviyo is not configured", async () => {
    KLAVIYO.configured = false;
    seedGuestOrder({ email: "jane@x.com", productId: SILVER });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect(H.db.reviews).toHaveLength(1);
    expect(KLAVIYO.track).not.toHaveBeenCalled();
  });

  it("never lets a Klaviyo failure fail an already-saved review", async () => {
    KLAVIYO.track.mockRejectedValueOnce(new Error("klaviyo 503"));
    seedGuestOrder({ email: "jane@x.com", productId: SILVER });
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status, json } = await postReview({ productId: SILVER, ...VALID });

    expect(status).toBe(201);
    expect((json?.review as Record<string, unknown>).rating).toBe(5);
    expect(H.db.reviews).toHaveLength(1);
    expect(KLAVIYO.track).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/reviews — per-IP rate limit (SEC-05 / SEC-10)", () => {
  const IP = { "cf-connecting-ip": "196.25.1.2" };

  it("turns away a client over its limit before reading or writing anything", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    CF.env = { RL_REVIEWS: { limit } };
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status, headers, json } = await postReview({ productId: SILVER, ...VALID }, IP);

    expect(status).toBe(429);
    expect(headers.get("Retry-After")).toBe("60");
    expect(json).toEqual({ error: "rate_limited" });
    expect(limit).toHaveBeenCalledWith({ key: "196.25.1.2" });
    expect(H.selects).toHaveLength(0); // never even looked the product up
    expect(H.db.reviews).toHaveLength(0);
    expect(KLAVIYO.track).not.toHaveBeenCalled();
  });

  it("carries on exactly as before when under the limit or when the limiter can't decide", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    CF.env = { RL_REVIEWS: { limit: async () => ({ success: true }) } };
    expect((await postReview({ productId: SILVER, ...VALID }, IP)).status).toBe(201);

    // Fails open: a broken binding, no binding at all, and no client IP.
    CF.env = {
      RL_REVIEWS: {
        limit: async () => {
          throw new Error("binding unavailable");
        },
      },
    };
    expect((await postReview({ productId: SILVER, rating: 4, body: "Edit one." }, IP)).status).toBe(200);
    CF.env = null;
    expect((await postReview({ productId: SILVER, rating: 3, body: "Edit two." }, IP)).status).toBe(200);
    CF.env = { RL_REVIEWS: { limit: async () => ({ success: false }) } };
    expect((await postReview({ productId: SILVER, rating: 2, body: "Edit three." })).status).toBe(200);

    expect(H.db.reviews).toHaveLength(1);
    expect(H.db.reviews[0].rating).toBe(2);
  });

  it("limits only submitting: reading the list and deleting your own review never are", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    await postReview({ productId: SILVER, ...VALID });

    const limit = vi.fn(async () => ({ success: false }));
    CF.env = { RL_REVIEWS: { limit } };

    const listed = await GET(
      new Request(`http://test.local/api/reviews?productId=${SILVER}`, { headers: IP }),
    );
    const deleted = await DELETE(
      new Request(`http://test.local/api/reviews?productId=${SILVER}`, {
        method: "DELETE",
        headers: IP,
      }),
    );

    expect(listed.status).toBe(200);
    expect(deleted.status).toBe(200);
    expect(limit).not.toHaveBeenCalled();
  });
});

describe("POST /api/reviews — the review reward fires once per account per piece (SEC-16)", () => {
  it("records the reward against the account and the piece when it fires", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    await postReview({ productId: GOLD, ...VALID });

    expect(KLAVIYO.track).toHaveBeenCalledTimes(1);
    // pieceKeyOf(): trimmed lower-case name + category, shared by every metal.
    expect(H.db.review_reward_events).toEqual([
      expect.objectContaining({ user_id: "user-1", piece_key: "aurora ring|cat-rings" }),
    ]);
  });

  it("does not fire again when the review is deleted and posted again, on either metal", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    expect((await postReview({ productId: SILVER, ...VALID })).status).toBe(201);
    expect(KLAVIYO.track).toHaveBeenCalledTimes(1);

    for (const productId of [SILVER, GOLD]) {
      expect((await deleteReview(productId)).status).toBe(200);
      // Still saved as a brand-new review, exactly as before. Only the coupon is held back.
      const again = await postReview({ productId, rating: 4, body: "Posting it again." });
      expect(again.status).toBe(201);
      expect(again.json?.review).toMatchObject({ is_own: true, rating: 4 });
    }

    expect(H.db.reviews).toHaveLength(1);
    expect(KLAVIYO.track).toHaveBeenCalledTimes(1);
    expect(H.db.review_reward_events).toHaveLength(1);
  });

  it("still fires for the same account's first review of a different piece", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    await postReview({ productId: SILVER, ...VALID });
    await postReview({ productId: DECOY, ...VALID });

    expect(KLAVIYO.track).toHaveBeenCalledTimes(2);
    const pieces = KLAVIYO.track.mock.calls.map(
      (call) => (call[2] as Record<string, unknown>).ProductName,
    );
    expect(pieces).toEqual(["Aurora Ring", "Nova Pendant"]);
  });

  it("still fires for every account that reviews the same piece", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    await postReview({ productId: SILVER, ...VALID });

    seedProfile("user-2", "Sam", "K");
    signIn({ id: "user-2", email: "sam@x.com" });
    await postReview({ productId: GOLD, ...VALID });

    expect(KLAVIYO.track).toHaveBeenCalledTimes(2);
    expect(H.db.review_reward_events.map((r) => r.user_id).sort()).toEqual(["user-1", "user-2"]);
  });

  it("spends nothing when no event is sent: Klaviyo off, or a guest review", async () => {
    KLAVIYO.configured = false;
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    await postReview({ productId: SILVER, ...VALID });

    KLAVIYO.configured = true;
    H.ctx.user = null;
    await postReview({ productId: SILVER, rating: 4, body: "Lovely.", name: "Jo" });

    expect(H.db.reviews).toHaveLength(2);
    expect(H.db.review_reward_events).toHaveLength(0);
    expect(KLAVIYO.track).not.toHaveBeenCalled();
  });

  it("fires every time, exactly as before, until migration 017 is applied", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // A fresh copy of the route, so its say-it-once latch starts unset
    // whatever ran before this test.
    vi.resetModules();
    const route = await import("./route");
    const post = async (body: unknown) =>
      (
        await route.POST(
          new Request("http://test.local/api/reviews", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
      ).status;
    H.errors.review_reward_events = {
      code: "PGRST205",
      message: "Could not find the table 'public.review_reward_events' in the schema cache",
    };
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    expect(await post({ productId: SILVER, ...VALID })).toBe(201);
    expect((await deleteReview(SILVER)).status).toBe(200);
    expect(await post({ productId: SILVER, ...VALID })).toBe(201);
    expect(await post({ productId: DECOY, ...VALID })).toBe(201);

    expect(KLAVIYO.track).toHaveBeenCalledTimes(3);
    const missingTableWarnings = warn.mock.calls.filter(([message]) =>
      String(message).includes("review_reward_events is missing"),
    );
    expect(missingTableWarnings).toHaveLength(1);
  });

  it("treats Postgres's own 'no such table' (42P01) the same way", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    H.errors.review_reward_events = {
      code: "42P01",
      message: 'relation "public.review_reward_events" does not exist',
    };
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    await postReview({ productId: SILVER, ...VALID });
    await deleteReview(SILVER);
    await postReview({ productId: SILVER, ...VALID });

    expect(KLAVIYO.track).toHaveBeenCalledTimes(2);
  });

  it("fires, as before, when recording the reward fails for any other reason", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });

    H.errors.review_reward_events = {
      code: "42501",
      message: "permission denied for table review_reward_events",
    };
    expect((await postReview({ productId: SILVER, ...VALID })).status).toBe(201);
    expect(KLAVIYO.track).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("reward claim failed"),
      expect.objectContaining({ code: "42501" }),
    );

    // The client rejecting outright (a network failure) is no different.
    H.errors.review_reward_events = new Error("fetch failed");
    await deleteReview(SILVER);
    expect((await postReview({ productId: SILVER, ...VALID })).status).toBe(201);
    expect(KLAVIYO.track).toHaveBeenCalledTimes(2);
  });
});

describe("/api/reviews — no reviewer id leaves the route (SEC-17)", () => {
  async function seedThreeReviews() {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    await postReview({ productId: SILVER, rating: 5, body: "Mine." });

    seedProfile("user-2", "Sam", "K");
    signIn({ id: "user-2", email: "sam@x.com" });
    await postReview({ productId: GOLD, rating: 4, body: "Sam's." });

    H.ctx.user = null;
    await postReview({ productId: SILVER, rating: 3, body: "A guest's.", name: "Jo" });
  }

  it("GET lists every review of the piece without user_id, marking only the caller's own", async () => {
    await seedThreeReviews();
    signIn({ id: "user-1", email: "jane@x.com" });

    const { status, json } = await getReviews(GOLD);

    expect(status).toBe(200);
    const reviews = json?.reviews as Record<string, unknown>[];
    expect(reviews).toHaveLength(3);
    for (const review of reviews) {
      expect(review).not.toHaveProperty("user_id");
      expect(typeof review.is_own).toBe("boolean");
    }
    expect(reviews.filter((r) => r.is_own).map((r) => r.body)).toEqual(["Mine."]);
    expect(json?.summary).toMatchObject({ average: 4, count: 3 });
  });

  it("GET marks nothing as own for a signed-out visitor, and never a guest's review", async () => {
    await seedThreeReviews();

    H.ctx.user = null;
    const signedOut = await getReviews(SILVER);
    const signedOutList = signedOut.json?.reviews as Record<string, unknown>[];
    expect(signedOutList).toHaveLength(3);
    expect(signedOutList.every((r) => r.is_own === false)).toBe(true);

    // An account with no review here: the guest row (user_id null) isn't theirs either.
    seedProfile("user-3", "Kim", "L");
    signIn({ id: "user-3", email: "kim@x.com" });
    const stranger = await getReviews(SILVER);
    const strangerList = stranger.json?.reviews as Record<string, unknown>[];
    expect(strangerList.every((r) => r.is_own === false)).toBe(true);
  });

  it("GET can't be kept by a shared cache, because is_own differs per caller", async () => {
    const { status, headers } = await getReviews(SILVER);

    expect(status).toBe(200);
    expect(headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("POST returns the saved review without user_id: own for an account, never for a guest", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    const created = await postReview({ productId: SILVER, ...VALID });
    const edited = await postReview({ productId: GOLD, rating: 3, body: "Edited." });

    H.ctx.user = null;
    const guest = await postReview({ productId: SILVER, ...VALID, name: "Jo" });

    expect(created.status).toBe(201);
    expect(created.json?.review).toMatchObject({ is_own: true, author_name: "Jane D." });
    expect(edited.status).toBe(200);
    expect(edited.json?.review).toMatchObject({ is_own: true, rating: 3 });
    expect(guest.status).toBe(201);
    expect(guest.json?.review).toMatchObject({ is_own: false, author_name: "Jo" });
    for (const { json } of [created, edited, guest]) {
      expect(json?.review).not.toHaveProperty("user_id");
    }
  });

  it("names its columns on every reviews query; none uses *", async () => {
    seedProfile("user-1");
    signIn({ id: "user-1", email: "jane@x.com" });
    await postReview({ productId: SILVER, ...VALID });
    await postReview({ productId: SILVER, rating: 4, body: "Edited." });
    await getReviews(SILVER);
    await deleteReview(SILVER);

    const reviewSelects = H.selects.filter((s) => s.table === "reviews").map((s) => s.cols);
    expect(reviewSelects.length).toBeGreaterThanOrEqual(6);
    for (const cols of reviewSelects) expect(cols).not.toContain("*");
  });
});
