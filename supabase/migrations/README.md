# Applying migrations

Apply migrations in numerical order in Supabase SQL Editor. `001` through `003` create tables and indexes; `004` adds updated-at triggers and RLS policies; `005` configures the upload cron; `006` grants Edge Function service-role access; `007` adds one-use OAuth state storage and links each channel to its OAuth connection. These files are numbered SQL scripts for SQL Editor application.

The `youtube_manager` schema should not be exposed as a public PostgREST schema. Sensitive tables receive no `authenticated` grants except policies that deny access.
