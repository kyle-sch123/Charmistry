-- 015_lock_down_catalogue_writes.sql
--
-- Security audit 2026-12-07, findings SEC-01 and SEC-02.
--
-- SEC-01: the live database carried two policies, "Auth users can manage
-- products" and "Auth users can manage categories" (FOR ALL, using
-- auth.role() = 'authenticated'). They predate customer accounts. Since
-- migration 008 every signed-in customer holds the authenticated role, so the
-- policies let any customer insert, update or delete products and categories
-- through the Data API. Every catalogue write in the app (/api/admin/**, the
-- review rating recompute in /api/reviews) and in scripts/ uses the service
-- role, which bypasses RLS, so nothing relies on these policies or grants.
-- The public read policies on both tables are untouched.
--
-- SEC-02: decrement_product_stock is SECURITY DEFINER. Migration 006 revoked
-- EXECUTE from PUBLIC only, but the schema's default privileges had already
-- granted it to anon and authenticated directly, so anyone holding the public
-- anon key could zero every product's stock. Only src/lib/inventory.ts calls
-- it, with the service role.

drop policy if exists "Auth users can manage products" on public.products;
drop policy if exists "Auth users can manage categories" on public.categories;

revoke insert, update, delete, truncate, references, trigger
  on public.products, public.categories
  from anon, authenticated;

revoke execute on function public.decrement_product_stock(jsonb)
  from public, anon, authenticated;
grant execute on function public.decrement_product_stock(jsonb)
  to service_role;
