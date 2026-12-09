# Database

## Supabase schema

All application and sensitive tables live in the `youtube_manager` PostgreSQL schema. Public schema is not used for OAuth tokens or internal data. The schema must be enabled in Supabase's exposed-schema list because the Node backend uses the Supabase data API with the service role; database grants deny `anon` and `authenticated` access to the schema.

## Tables

- `yt_accounts`: Google/YouTube channel metadata and connection status.
- `yt_oauth_connections`: encrypted OAuth credentials; no browser access.
- `yt_oauth_states`: hashed, one-use OAuth state values with short expirations; no browser access.
- `yt_proxies`: optional proxy configuration; encrypted credentials; no browser access.
- `yt_videos`: source video and thumbnail metadata.
- `yt_upload_tasks`: scheduling, execution state, YouTube video ID, retry count, and errors.
- `yt_video_stats`: recorded Data/Analytics metrics.
- `yt_comments`: comment snapshots and moderation status.
- `yt_upload_logs`: task-level audit and diagnostic logs.

## Migrations

Migrations are split by data responsibility:

- `001_youtube_manager_accounts_connections.sql`
- `002_youtube_manager_videos_tasks.sql`
- `003_youtube_manager_stats_comments.sql`
- `004_youtube_manager_rls.sql`
- `005_youtube_manager_upload_cron.sql`
- `006_youtube_manager_edge_function_grants.sql`
- `007_youtube_manager_oauth_channels.sql`
- `008_youtube_manager_channel_proxies.sql`

Migration `007` adds the OAuth connection foreign key to channels and stores short-lived, single-use OAuth state hashes. Migration `008` assigns at most one unique proxy to each channel and disables the old Supabase Cron upload worker.

## Ownership model

Most tables store `user_id` directly or inherit it through an owned account/task/video. RLS policies use `auth.uid()` and are only intended for `authenticated` Supabase sessions. Sensitive tables explicitly deny browser access through grants and RLS.

`yt_upload_logs` is visible only to its authenticated owner. Upload workers use the service-role backend connection and perform explicit ownership checks before acting.

## Important indexes

- Account: unique `(user_id, channel_id)`, unique `proxy_id`, status, and last sync time.
- Tasks: account, video, status, scheduled time, and YouTube video ID.
- Stats: unique/lookup-friendly account plus video plus recorded time.
- Comments: unique `(account_id, comment_id)` and video/published-time indexes.
- Logs: task/account/user and creation-time indexes.

## Encryption

Token and credential columns remain encrypted at rest using application-layer encryption. PostgreSQL does not store plaintext values. Encryption keys belong only in the Node backend environment.
