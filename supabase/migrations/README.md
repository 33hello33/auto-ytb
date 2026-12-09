# Applying migrations

Apply migrations in numerical order in Supabase SQL Editor. `001` through `003` create tables and indexes; `004` adds updated-at triggers and RLS policies; `005` configures the legacy upload cron; `006` grants Edge Function service-role access; `007` adds one-use OAuth state storage and links channels to OAuth connections; `008` links unique proxies to channels and removes the legacy cron schedule. Current API and uploads run on the Node backend.

The `youtube_manager` schema should not be exposed as a public PostgREST schema. Sensitive tables receive no `authenticated` grants except policies that deny access.
