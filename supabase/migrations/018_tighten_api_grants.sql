-- 018_tighten_api_grants.sql
--
-- Security audit 2026-12-07: SEC-14. The anon and authenticated roles (the
-- browser's anon key and a signed-in customer's session) held every privilege
-- on every storefront table, so row-level security was the only barrier, and
-- every new table inherited the same.
--
-- This grants those two roles exactly what the site uses today and nothing
-- else. RLS policies are unchanged and still decide WHICH rows a role sees;
-- these grants decide WHAT it may do at all, so a missing or mistaken policy
-- can no longer become a write path. service_role (every API route and the
-- PayFast ITN) is not touched.
--
-- What the site does with the anon key or a customer session (src/, 2026-12-07):
--   storefront, anon or signed in: read products, categories, shipping_rates, reviews
--   account pages, checkout prefill: read own orders, order_items, profiles
--   account settings: update 7 own profile columns (SettingsClient.tsx)
--   wishlist: read, add (insert ... on conflict do nothing) and remove own items
-- Each of those queries was replayed as anon and as a real customer, with
-- these grants, inside a transaction that was rolled back; all succeeded, and
-- writes the site never makes (orders, discount codes, reviews, profile
-- inserts, marketing_opt_in) were refused. Sign-up is unaffected: the
-- auth.users trigger calls handle_new_user(), a SECURITY DEFINER function.

-- ---------------------------------------------------------------------------
-- Existing tables: reset to the minimum. REVOKE ALL on a table also removes
-- any column-level privileges, so this is safe to re-run.
-- ---------------------------------------------------------------------------

revoke all on table
  public.categories,
  public.discount_codes,
  public.order_items,
  public.orders,
  public.products,
  public.profiles,
  public.reviews,
  public.shipping_rates,
  public.wishlist_items
  from anon, authenticated;

-- Storefront reads, signed in or not.
grant select on table
  public.products,
  public.categories,
  public.shipping_rates,
  public.reviews
  to anon, authenticated;

-- A customer's own records (RLS limits each to the customer's rows).
grant select on table
  public.orders,
  public.order_items,
  public.profiles,
  public.wishlist_items
  to authenticated;

-- Account settings. marketing_opt_in is changed only through
-- /api/account/marketing (service role), which also syncs Klaviyo.
grant update (
  first_name,
  last_name,
  phone,
  default_address_line1,
  default_address_line2,
  default_city,
  default_postal_code
) on table public.profiles to authenticated;

-- Wishlist add and remove. The add is an upsert with ignoreDuplicates, which
-- PostgREST sends as INSERT ... ON CONFLICT DO NOTHING: no UPDATE needed.
grant insert, delete on table public.wishlist_items to authenticated;

-- discount_codes: nothing. Codes are only ever read and written server-side.

-- ---------------------------------------------------------------------------
-- New objects: stop handing anon and authenticated every privilege on tables,
-- sequences and functions that migrations (run as postgres) create in public.
-- From now on a migration must grant what the browser needs explicitly; see
-- AGENTS.md. service_role keeps its default grants.
--
-- Postgres itself still grants EXECUTE on every new function to PUBLIC, so a
-- new SECURITY DEFINER function still needs
--   revoke execute on function ... from public;
-- as 015 and 016 do. Removing the explicit anon/authenticated defaults below
-- means that one revoke is now enough.
-- ---------------------------------------------------------------------------

alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on functions from anon, authenticated;
