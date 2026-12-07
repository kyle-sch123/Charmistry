/**
 * GET /api/cart/suggestions?exclude=slug-a,slug-b — up to 3 purchasable
 * pieces for the cart drawer's "Frequently bought with" strip.
 *
 * Best sellers first (review_count, then rating), consolidated to one row per
 * piece (the shop-grid rule) so two metals of the same piece never both
 * appear. `exclude` carries the cart's current slugs; exclusion is by PIECE,
 * not slug, so the gold variant of something already in the bag isn't
 * suggested back in silver. Jewellery boxes are fair game — they pair well
 * with everything.
 *
 * Hidden pieces (products.shop_hidden, migration 011) are never suggested,
 * the same rule as /api/bestsellers and every other browse surface (security
 * audit SEC-22). The filter runs after the exclusion pass rather than in the
 * query: a hidden variant can still be in the bag (collection pages and direct
 * links sell them), and it must go on excluding its whole piece exactly as
 * before, or the visible metal of a piece already in the bag would be
 * suggested back.
 */

import { createServerSupabase } from "@/lib/supabase-server";
import { pickPieceRepresentatives, pieceKeyOf } from "@/lib/pieces";
import type { ProductWithCategory } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PRODUCT_SELECT =
  "id, name, slug, description, price, category_id, metal, badge, material, size, image_url, images, in_stock, rating, review_count, quantity, created_at, shop_featured, shop_hidden, categories(name, slug)";

const LIMIT = 3;

type SuggestionRow = ProductWithCategory & { shop_hidden: boolean | null };

/**
 * Visible to browsing: strictly `shop_hidden = false`, the SQL test
 * /api/bestsellers applies, so a NULL counts as hidden there and here alike.
 */
function isShopVisible(row: SuggestionRow): boolean {
  return row.shop_hidden === false;
}

/** shop_hidden only drives the filter; the response keeps the shape it always had. */
function withoutHiddenFlag(row: SuggestionRow): ProductWithCategory {
  const product: Partial<SuggestionRow> = { ...row };
  delete product.shop_hidden;
  return product as ProductWithCategory;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const exclude = new Set(
    (searchParams.get("exclude") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const supabase = createServerSupabase();
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .eq("in_stock", true)
    .gt("quantity", 0)
    .order("review_count", { ascending: false })
    .order("rating", { ascending: false, nullsFirst: false })
    .limit(60);

  if (error) {
    console.error("Cart suggestions API error", error);
    return Response.json({ error: "failed_to_load" }, { status: 500 });
  }

  const rows = (data ?? []) as unknown as SuggestionRow[];
  // Piece keys of everything already in the bag — any variant row whose slug
  // is excluded marks its whole piece as excluded. Hidden rows count here.
  const excludedPieces = new Set(
    rows.filter((r) => exclude.has(r.slug)).map((r) => pieceKeyOf(r)),
  );

  // Hidden rows drop out before a representative is chosen, so a piece with
  // one hidden metal is shown by its visible one, as on /shop.
  const suggestions = pickPieceRepresentatives(rows.filter(isShopVisible))
    .filter((r) => !exclude.has(r.slug) && !excludedPieces.has(pieceKeyOf(r)))
    .slice(0, LIMIT)
    .map(withoutHiddenFlag);

  return Response.json({ products: suggestions });
}
