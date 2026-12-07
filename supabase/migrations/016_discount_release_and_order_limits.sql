-- 016_discount_release_and_order_limits.sql
--
-- Security audit 2026-12-07: SEC-08 (discount-code uses held by unpaid
-- orders), SEC-09 (backstop length limits on orders), SEC-21 (pinned
-- search_path on the orders trigger, limits on the public image bucket).
--
-- Additive only: two nullable columns, three service-role-only functions,
-- CHECKs every existing row already satisfies, a function setting and bucket
-- limits. The code deployed today keeps working unchanged; the release that
-- ships with this migration writes orders.discount_code_id and calls the
-- functions (src/lib/discounts.ts).

-- ---------------------------------------------------------------------------
-- SEC-08: a typed code's use is consumed when checkout creates the order,
-- before any payment. These let an order that won't be paid give its use back,
-- exactly once, and take it again if it is paid after all.
-- ---------------------------------------------------------------------------

alter table public.orders
  add column if not exists discount_code_id uuid
    references public.discount_codes (id) on delete set null,
  add column if not exists discount_released_at timestamptz;

comment on column public.orders.discount_code_id is
  'The discount_codes row whose use this order consumed (null for bundles or no code).';
comment on column public.orders.discount_released_at is
  'When this unpaid order gave its discount-code use back; cleared if it is paid after all.';

create index if not exists orders_unreleased_discount_idx
  on public.orders (discount_code_id, created_at)
  where discount_code_id is not null and discount_released_at is null;

-- Give back the use held by an order that is now cancelled or failed. The
-- conditional update claims the release, so it happens at most once per order
-- however many cancel/ITN paths call it.
create or replace function public.release_order_discount(p_order_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code uuid;
begin
  update public.orders
     set discount_released_at = now()
   where id = p_order_id
     and status in ('cancelled', 'failed')
     and discount_code_id is not null
     and discount_released_at is null
  returning discount_code_id into v_code;

  if v_code is null then
    return false;
  end if;

  update public.discount_codes
     set uses_count = greatest(0, uses_count - 1)
   where id = v_code;
  return true;
end;
$$;

-- A released order was paid after all (PayFast lets a cancelled order complete
-- in the same session): count its use again. Unconditional on max_uses, since
-- the customer has already paid the discounted price.
create or replace function public.reclaim_order_discount(p_order_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code uuid;
begin
  update public.orders
     set discount_released_at = null
   where id = p_order_id
     and status = 'paid'
     and discount_code_id is not null
     and discount_released_at is not null
  returning discount_code_id into v_code;

  if v_code is null then
    return false;
  end if;

  update public.discount_codes
     set uses_count = uses_count + 1
   where id = v_code;
  return true;
end;
$$;

-- Free the uses of one code held by orders still unpaid two hours after
-- checkout. Called when the code looks exhausted, so abandoned (or hostile)
-- unpaid orders can't lock real customers out of a limited code. The order
-- itself stays pending; if it is paid later, reclaim_order_discount counts the
-- use again.
create or replace function public.release_stale_discount_uses(p_code_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_released integer;
begin
  with released as (
    update public.orders
       set discount_released_at = now()
     where discount_code_id = p_code_id
       and status = 'pending'
       and discount_released_at is null
       and created_at < now() - interval '2 hours'
    returning 1
  )
  select count(*) into v_released from released;

  if v_released > 0 then
    update public.discount_codes
       set uses_count = greatest(0, uses_count - v_released)
     where id = p_code_id;
  end if;
  return v_released;
end;
$$;

revoke all on function public.release_order_discount(uuid) from public, anon, authenticated;
revoke all on function public.reclaim_order_discount(uuid) from public, anon, authenticated;
revoke all on function public.release_stale_discount_uses(uuid) from public, anon, authenticated;
grant execute on function public.release_order_discount(uuid) to service_role;
grant execute on function public.reclaim_order_discount(uuid) to service_role;
grant execute on function public.release_stale_discount_uses(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- SEC-09: database backstop for the checkout field caps. Twice the API caps
-- (src/lib/checkout-limits.ts), so only a payload that bypassed the API could
-- ever hit them. NULLs pass a CHECK, so optional fields need no coalesce.
-- ---------------------------------------------------------------------------

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'orders_field_lengths'
       and conrelid = 'public.orders'::regclass
  ) then
    alter table public.orders
      add constraint orders_field_lengths check (
        char_length(email) <= 508
        and char_length(first_name) <= 200
        and char_length(last_name) <= 200
        and char_length(phone) <= 64
        and char_length(shipping_address_line1) <= 400
        and char_length(shipping_address_line2) <= 400
        and char_length(shipping_city) <= 200
        and char_length(shipping_postal_code) <= 32
        and char_length(shipping_country) <= 112
        and char_length(notes) <= 1000
      );
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- SEC-21: advisor items.
-- ---------------------------------------------------------------------------

-- The trigger only calls now(), which lives in pg_catalog (always searched).
alter function public.set_orders_updated_at() set search_path = '';

-- Public image bucket: images only, 20 MB each. Everything stored today is
-- JPEG or WebP under 2 MB, and the admin upload route already converts to WebP
-- under 8 MB; uploads need the service role either way.
update storage.buckets
   set file_size_limit = 20971520,
       allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']
 where id = 'Charmistry Assets';
