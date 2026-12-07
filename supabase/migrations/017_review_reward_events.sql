-- 017_review_reward_events.sql
--
-- Security audit 2026-12-07, finding SEC-16.
--
-- /api/reviews fires Klaviyo's "Submitted Review" event (the review-reward
-- coupon flow) for each NEW review by a signed-in account. Editing a review
-- never fired it, but deleting the review and posting it again did, so one
-- free account could collect a coupon per delete-and-re-post.
--
-- This table records, once per (account, piece), that the event was sent. The
-- route inserts with ON CONFLICT DO NOTHING and fires only when its insert
-- actually added the row, so the event goes out at most once per account per
-- piece, however often the review is deleted and re-posted, and two racing
-- submits can't both win. An account's first review of a different piece
-- still fires, exactly as before.
--
-- piece_key is pieceKeyOf() from src/lib/pieces.ts:
--   lower(trimmed product name) || '|' || coalesce(category_id::text, '')
-- the same (name, category) grouping that defines a piece for reviews, the
-- shop grid and the cart, so every metal variant of a piece shares one key.
-- Product ids are not used because a piece's variant rows can be added or
-- removed; the name and category are what identify the piece.
--
-- Until this migration is applied the route sees "table not found" (42P01 /
-- PGRST205) and fires every reward as it always has, so the app can ship
-- first. It also fires on any other error from this table: a rare duplicate
-- coupon is a smaller cost than a genuine reviewer missing theirs.
--
-- Only the service role touches this table, and only to read and to insert.
-- Rows are never updated or deleted by the app; deleting an account removes
-- its rows through the foreign key. RLS is on with no policies, and anon and
-- authenticated hold no privileges at all (the schema's default privileges
-- would otherwise hand them everything; see 018).
--
-- Idempotent: safe to re-run.

create table if not exists public.review_reward_events (
  user_id uuid not null references auth.users (id) on delete cascade,
  piece_key text not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, piece_key)
);

comment on table public.review_reward_events is
  'One row per (account, piece) whose "Submitted Review" Klaviyo reward event has been sent. Written by /api/reviews (service role) with ON CONFLICT DO NOTHING; the event fires only when the insert adds a row. Never updated or deleted by the app.';
comment on column public.review_reward_events.piece_key is
  'pieceKeyOf() in src/lib/pieces.ts: lower(trimmed product name) || ''|'' || coalesce(category_id::text, '''').';

alter table public.review_reward_events enable row level security;

-- Deny everything to the browser roles, and keep the service role to exactly
-- what the route does (insert ... on conflict do nothing returning, which
-- needs INSERT and SELECT but not UPDATE). That makes the table append-only
-- for the app, and out of the browser roles' reach through the Data API.
revoke all on table public.review_reward_events from public, anon, authenticated;
revoke all on table public.review_reward_events from service_role;
grant select, insert on table public.review_reward_events to service_role;

-- Optional, deliberately NOT run here: reviews written by signed-in accounts
-- before this migration have no row, so each could earn the event once more
-- after a delete and re-post. To close that too, run once after applying:
--
--   insert into public.review_reward_events (user_id, piece_key)
--   select distinct r.user_id,
--          lower(btrim(p.name)) || '|' || coalesce(p.category_id::text, '')
--   from public.reviews r
--   join public.products p on p.id = r.product_id
--   where r.user_id is not null
--   on conflict do nothing;
--
-- btrim() only strips spaces where JavaScript's trim() strips all whitespace,
-- so a name padded with tabs or newlines would get a key the route never
-- produces; that review would simply earn the event once more, as today.
