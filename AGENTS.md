<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Database migrations

Since migration 018, new tables, sequences and functions in `public` give the `anon` and `authenticated` roles nothing by default. A migration that adds something the browser reads or writes with the anon key or a customer's session must enable RLS and grant exactly the privileges needed (see 018 for the pattern). Server code using the service role needs no grants. A new `SECURITY DEFINER` function still needs `revoke execute on function ... from public`, because Postgres grants EXECUTE to PUBLIC by default.
