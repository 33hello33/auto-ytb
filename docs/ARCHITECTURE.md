# Architecture

## Repository layout

- `frontend/`: React + Vite web application. Uses Supabase Auth for the browser session and calls the `api` Edge Function for sensitive operations.
- `supabase/functions/api/`: Edge Function API, Google OAuth callback, YouTube synchronization, R2 upload signing, and token handling.
- `supabase/functions/upload-worker/`: Edge Function worker for scheduled YouTube uploads.
- `supabase/migrations/`: Versioned PostgreSQL migrations. Application data is isolated in the `youtube_manager` schema.
- `docs/`: Architecture and operational documentation.

## Runtime components

```text
Browser -> local Vite (React, localhost:5173)
        -> Supabase Auth
        -> Supabase Edge Function API
             -> youtube_manager tables (Supabase PostgreSQL)
             -> Google OAuth / YouTube Data APIs
             -> Cloudflare R2
Supabase Cron -> upload-worker Edge Function -> YouTube
```

## Security boundaries

- Browser auth uses a Supabase user session only.
- The Edge Function verifies the Supabase JWT and resolves the authenticated user before processing requests.
- OAuth client secret, refresh/access tokens, R2 secrets, Supabase service-role key, and encryption keys stay in Supabase Edge Function secrets.
- The OAuth table and proxy credentials are in `youtube_manager` and denied to browser roles.
- Every account, video, task, log, proxy, and stats operation verifies ownership in the Edge Function.
- RLS is enabled on every application table and rejects cross-user access.

## OAuth flow

1. The frontend requests `/api/youtube/oauth/start` from the `api` Edge Function and receives a Google authorization URL.
2. The Edge Function creates a random, one-use state value; only its hash, user ID, and ten-minute expiry are stored server-side.
3. Google redirects to `/functions/v1/api/youtube/oauth/callback`. The Edge Function consumes the state once, exchanges the code, verifies the OpenID Connect subject, and encrypts the access and refresh tokens.
4. `channels.list(mine=true)` is paginated, and every channel actually returned is upserted into `youtube_manager.yt_accounts` with its `oauth_connection_id`.
5. One OAuth connection can therefore own multiple channel records; a user's separate Google identities are kept separate as well.

The consent request asks only for `openid`, `email`, `profile`, `youtube.upload`, `youtube.readonly`, and `yt-analytics.readonly`. Read-only YouTube scopes cover channel metadata and comment/statistics reads; no comment write/moderation scope is requested.

The Google sign-in/consent screen selects a Google identity; it is not a guaranteed YouTube Brand Account/channel picker. YouTube Data API `channels.list` with `mine=true` returns channels owned by the authenticated user, and the app only displays channels returned by that API. Brand Account or delegated channels are not assumed to be available: verify the actual channel list for each production account and ensure the Google identity has the required YouTube access before reconnecting. See the [channels.list reference](https://developers.google.com/youtube/data/reference/rest/v3/channels/list).

Refreshing reuses each connection's encrypted refresh token and preserves it when Google omits a replacement. `invalid_grant` marks the connection and its channels as requiring authorization again. Channel status checks verify that the channel is still returned for that OAuth identity. Removing one channel leaves a shared connection intact; removing its final channel revokes the Google token and deletes the connection.

## Upload flow

1. The browser creates a video metadata record and receives an Edge Function-authorized R2 upload URL.
2. The browser uploads the file to R2.
3. Supabase Cron invokes `upload-worker`, which claims eligible tasks and streams the R2 object to the YouTube resumable upload API.
4. Status and error information are written to upload tasks and logs.

## Analytics

YouTube Data API synchronization collects channel and video metadata/comments. Analytics access is authorized and can be extended to record watch-time and subscriber metrics into `yt_video_stats`.
