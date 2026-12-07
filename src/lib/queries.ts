/**
 * Catalogue reads via the anon Supabase client.
 *
 * This file is the public read surface — everything here is callable from
 * Server Components or directly from the browser via the same anon key.
 * Writes never go through this module; see /api/* routes for those.
 *
 * Two non-obvious behaviours worth knowing about:
 * - getShopProducts() de-duplicates by (name + category_id). The DB stores
 *   one row per metal variant; the shop grid shows one tile per piece, and
 *   the variant picker on the PDP surfaces the metals.
 * - getProductImages() lists a Supabase Storage bucket by prefix-matching
 *   the product slug. If the bucket isn't list-able by the anon role the
 *   call returns []; the PDP falls back to the row's image_url + images[].
 */

import { supabase } from "./supabase";
import { pickPieceRepresentatives } from "./pieces";
import { EVERYDAY_EDIT_BUNDLE } from "./bundles";
import { PUBLIC_REVIEW_COLUMNS, toPublicReview, type PublicReview } from "./reviews";
import type {
  MetalType,
  ProductWithCategory,
  CategoryWithCount,
  Review,
} from "@/types";

const PRODUCT_SELECT = "*, categories(name, slug)";

export async function getProducts(): Promise<ProductWithCategory[]> {
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .order("name");

  if (error) throw error;
  return data as ProductWithCategory[];
}

export async function getProductsByCategory(
  categorySlug: string,
): Promise<ProductWithCategory[]> {
  const { data, error } = await supabase
    .from("products")
    .select("*, categories!inner(name, slug)")
    .eq("categories.slug", categorySlug)
    .order("name");

  if (error) throw error;
  return data as ProductWithCategory[];
}

export type ShopSort =
  | "best-selling"
  | "price-asc"
  | "price-desc"
  | "newest"
  | "name-asc";

export interface ShopQuery {
  categorySlug?: string;
  sort?: ShopSort;
  inStockOnly?: boolean;
  minPrice?: number;
  maxPrice?: number;
  metals?: MetalType[];
}

/**
 * Single entry point for the /shop page. Applies category, availability and
 * price filters then sorts server-side via Supabase so pagination/total count
 * stay correct.
 */
export async function getShopProducts(
  opts: ShopQuery = {},
): Promise<ProductWithCategory[]> {
  const {
    categorySlug,
    sort = "best-selling",
    inStockOnly,
    minPrice,
    maxPrice,
    metals,
  } = opts;

  // categories!inner is required only when filtering by slug; otherwise leave
  // the join optional so products without a category still come through.
  const select = categorySlug
    ? "*, categories!inner(name, slug)"
    : PRODUCT_SELECT;

  // shop_hidden rows never reach a browse surface — see the note on the
  // products.shop_hidden column (migration 011). The product PAGE stays
  // reachable; only discovery is filtered.
  let query = supabase.from("products").select(select).eq("shop_hidden", false);

  if (categorySlug) query = query.eq("categories.slug", categorySlug);
  if (inStockOnly) query = query.eq("in_stock", true);
  if (typeof minPrice === "number") query = query.gte("price", minPrice);
  if (typeof maxPrice === "number") query = query.lte("price", maxPrice);
  if (metals && metals.length > 0) query = query.in("metal", metals);

  switch (sort) {
    case "price-asc":
      query = query.order("price", { ascending: true });
      break;
    case "price-desc":
      query = query.order("price", { ascending: false });
      break;
    case "newest":
      query = query.order("created_at", { ascending: false });
      break;
    case "name-asc":
      query = query.order("name", { ascending: true });
      break;
    case "best-selling":
    default:
      query = query
        .order("review_count", { ascending: false })
        .order("rating", { ascending: false, nullsFirst: false });
      break;
  }

  const { data, error } = await query;
  if (error) throw error;

  // One tile per piece. Which metal variant represents it is the owner's call
  // (products.shop_featured, set in /admin/catalogue); with nothing chosen this
  // falls back to the best-ranked variant.
  return pickPieceRepresentatives((data ?? []) as ProductWithCategory[]);
}

/** Min/max price across the catalogue — used to seed the price filter UI. */
export async function getPriceBounds(): Promise<{ min: number; max: number }> {
  const { data, error } = await supabase
    .from("products")
    .select("price")
    .order("price", { ascending: true });

  if (error) throw error;
  if (!data || data.length === 0) return { min: 0, max: 0 };
  const prices = data.map((r) => Number(r.price));
  return {
    min: Math.floor(prices[0]),
    max: Math.ceil(prices[prices.length - 1]),
  };
}

export async function getInStockProducts(): Promise<ProductWithCategory[]> {
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .eq("in_stock", true)
    .order("name");

  if (error) throw error;
  return data as ProductWithCategory[];
}

export async function getProductBySlug(
  slug: string,
): Promise<ProductWithCategory | null> {
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .eq("slug", slug)
    .maybeSingle();

  if (error) throw error;
  return (data as ProductWithCategory | null) ?? null;
}

export async function getAllProductSlugs(): Promise<string[]> {
  const { data, error } = await supabase.from("products").select("slug");
  if (error) throw error;
  return (data ?? []).map((r) => r.slug as string);
}

/**
 * Fetch every product sharing the same (trimmed) name + category — i.e. the
 * metal variants of the same piece. The current product is included so the
 * caller can key off it.
 */
export async function getProductVariants(
  name: string,
  categoryId: string | null,
): Promise<ProductWithCategory[]> {
  if (!categoryId) return [];
  const trimmed = name.trim();
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .ilike("name", trimmed)
    .eq("category_id", categoryId)
    .order("metal", { ascending: true, nullsFirst: false });

  if (error) throw error;
  return data as ProductWithCategory[];
}

/**
 * Resolve every product row that makes up a "piece" — the metal variants
 * sharing a (trimmed) name + category. Reviews are aggregated across this set,
 * so the API and the read helper below both key off it. Mirrors the grouping
 * getProductVariants / getShopProducts use. When categoryId is null the piece
 * is the set of same-named rows without a category.
 */
export async function getPieceProductIds(
  name: string,
  categoryId: string | null,
): Promise<string[]> {
  const trimmed = name.trim();
  let query = supabase.from("products").select("id").ilike("name", trimmed);
  query = categoryId
    ? query.eq("category_id", categoryId)
    : query.is("category_id", null);

  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((r) => r.id as string);
}

/**
 * All reviews for a piece (across its metal variants), newest first. Public
 * read via the anon client — the reviews_anon_read RLS policy allows it. The
 * caller derives the star summary with computeRatingSummary().
 *
 * Named columns, never `*`: reviewers' user_id isn't public (security audit
 * SEC-17), and once anon loses column access to it a `*` read would fail. An
 * anonymous read can't know who is looking, so nothing comes back marked as the
 * reader's own; ReviewSection asks /api/reviews for that once it knows the
 * shopper is signed in.
 */
export async function getPieceReviews(
  name: string,
  categoryId: string | null,
): Promise<PublicReview[]> {
  const productIds = await getPieceProductIds(name, categoryId);
  if (productIds.length === 0) return [];

  const { data, error } = await supabase
    .from("reviews")
    .select(PUBLIC_REVIEW_COLUMNS)
    .in("product_id", productIds)
    .order("created_at", { ascending: false });

  if (error) throw error;
  return ((data ?? []) as Omit<Review, "user_id">[]).map((row) =>
    toPublicReview(row, null),
  );
}

/**
 * Candidate pieces for the PDP "Create Your Own Stack" builder — purchasable
 * (in stock, quantity > 0) products across the given category slugs, best
 * sellers first, returned keyed by category slug so the builder can render one
 * slot per category.
 *
 * Unlike the shop grid, rows are NOT consolidated to one per piece here: the
 * builder's Gold/Silver toggle filters by metal client-side, so it needs every
 * variant row. The builder itself applies pickPieceRepresentatives after
 * filtering (one tile per piece within the chosen metal view) and caps what it
 * shows.
 */
export async function getStackCandidates(
  categorySlugs: string[],
): Promise<Record<string, ProductWithCategory[]>> {
  if (categorySlugs.length === 0) return {};
  const { data, error } = await supabase
    .from("products")
    .select("*, categories!inner(name, slug)")
    .in("categories.slug", categorySlugs)
    .eq("shop_hidden", false)
    .eq("in_stock", true)
    .gt("quantity", 0)
    .order("review_count", { ascending: false })
    .order("rating", { ascending: false, nullsFirst: false });

  if (error) throw error;

  const byCategory: Record<string, ProductWithCategory[]> = {};
  for (const product of (data ?? []) as ProductWithCategory[]) {
    const categorySlug = product.categories?.slug;
    if (!categorySlug) continue;
    (byCategory[categorySlug] ??= []).push(product);
  }
  return byCategory;
}

export async function getRelatedProducts(
  categoryId: string | null,
  excludeId: string,
  limit = 4,
): Promise<ProductWithCategory[]> {
  if (!categoryId) return [];
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .eq("category_id", categoryId)
    .neq("id", excludeId)
    .eq("shop_hidden", false)
    .eq("in_stock", true)
    .limit(limit);

  if (error) throw error;
  return data as ProductWithCategory[];
}

/**
 * The PostgREST `or` filter behind searchProducts: name or description
 * contains the term, case-insensitively. Null for a blank term.
 *
 * Two layers of escaping, in this order:
 *  1. LIKE: `%`, `_` and `\` in the term are backslash-escaped so they match
 *     literally rather than as wildcards (as before).
 *  2. PostgREST (security audit SEC-20): the pattern is wrapped in double
 *     quotes, with `"` and `\` backslash-escaped inside them. Unquoted, a
 *     comma in the term started a new filter condition and a closing bracket
 *     ended the list, so a crafted search could add conditions of its own (or
 *     just break the query); quoted, every character is part of the value.
 *
 * PostgREST removes one level of backslashes from a quoted value, which is why
 * step 1's backslashes are doubled by step 2: the pattern that reaches Postgres
 * is exactly the one it received before quoting, so every search that used to
 * work returns the same rows. (`*` is still PostgREST's alias for `%` in a
 * LIKE pattern, quoted or not, so that behaves as before too.)
 */
export function buildProductSearchFilter(term: string): string | null {
  const trimmed = term.trim();
  if (!trimmed) return null;
  const likePattern = `%${trimmed.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const value = `"${likePattern.replace(/["\\]/g, (c) => `\\${c}`)}"`;
  return `name.ilike.${value},description.ilike.${value}`;
}

export async function searchProducts(
  term: string,
  limit = 8,
): Promise<ProductWithCategory[]> {
  const filter = buildProductSearchFilter(term);
  if (!filter) return [];
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .eq("shop_hidden", false)
    .or(filter)
    .limit(limit);

  if (error) throw error;
  return data as ProductWithCategory[];
}

export interface EditPricing {
  /** Sum of the edit's pieces at their live catalogue prices. */
  regularTotal: number;
  /** What the customer actually pays — regularTotal minus the bundle saving. */
  bundlePrice: number;
  savings: number;
}

/**
 * Live pricing for the Everyday Edit, for every surface that advertises it.
 *
 * The edit's price is NOT a constant: it's the sum of five catalogue rows, so
 * repricing any single piece moves it. Hard-coding the total (as the home page
 * and /collections index used to) means the advertised price silently drifts
 * from what /api/checkout charges — the bug this exists to prevent.
 *
 * Returns null when a piece can't be resolved, since a partial sum would
 * advertise a total lower than the cart will charge. Callers should hide the
 * price rather than show a wrong one.
 */
export async function getEditPricing(): Promise<EditPricing | null> {
  const slugs = EVERYDAY_EDIT_BUNDLE.itemSlugs;
  const { data, error } = await supabase
    .from("products")
    .select("slug, price")
    .in("slug", slugs);

  if (error) throw error;

  const priceBySlug = new Map(
    (data ?? []).map((r) => [r.slug as string, Number(r.price)]),
  );

  let regularTotal = 0;
  for (const slug of slugs) {
    const price = priceBySlug.get(slug);
    if (price === undefined || !Number.isFinite(price)) return null;
    regularTotal += price;
  }

  const savings = EVERYDAY_EDIT_BUNDLE.discountPerSet;
  return {
    regularTotal: Number(regularTotal.toFixed(2)),
    bundlePrice: Number(Math.max(0, regularTotal - savings).toFixed(2)),
    savings,
  };
}

export async function getCategories(): Promise<CategoryWithCount[]> {
  const { data: categories, error: catError } = await supabase
    .from("categories")
    .select("*")
    .order("name");

  if (catError) throw catError;

  const { data: counts, error: countError } = await supabase
    .from("products")
    .select("category_id");

  if (countError) throw countError;

  const countMap = new Map<string, number>();
  for (const row of counts) {
    if (row.category_id) {
      countMap.set(row.category_id, (countMap.get(row.category_id) || 0) + 1);
    }
  }

  return categories.map((cat) => ({
    ...cat,
    product_count: countMap.get(cat.id) || 0,
  })) as CategoryWithCount[];
}

export async function getProductImages(productName: string): Promise<string[]> {
  const bucketName = process.env.S3_BUCKET_NAME ?? "Charmistry Assets";

  const { data, error } = await supabase.storage
    .from(bucketName)
    .list("", { limit: 100 });

  if (error) {
    console.warn("getProductImages: bucket list failed", error);
    return [];
  }
  if (!data) return [];

  // Match the slug as a word-boundary prefix (e.g. "ring" matches "ring-gold.jpg"
  // but not "ring-set-silver.jpg"). Avoids unrelated products bleeding in.
  const slug = productName.toLowerCase().replace(/\s+/g, "-");
  const slugPattern = new RegExp(`(^|[/_-])${escapeRegex(slug)}([_.-]|$)`, "i");

  const matched = data
    .filter((file) => slugPattern.test(file.name))
    .map((file) => {
      const { data: urlData } = supabase.storage
        .from(bucketName)
        .getPublicUrl(file.name);
      return urlData.publicUrl;
    });

  return matched;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
