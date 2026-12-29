# Architecture

## Repository layout

- `frontend/`: React + Vite web application. Uses Supabase Auth for browser sessions and calls the Node API.
- `backend/`: Express API and single-instance scheduler. Handles Google OAuth, encrypted credentials, channel-specific proxy routing, and R2 uploads.
- `supabase/functions/`: Legacy Edge Function sources; the API and upload-worker are no longer used by the app.
- `supabase/migrations/`: Versioned PostgreSQL migrations. Application data is isolated in the `youtube_manager` schema.
- `docs/`: Architecture and operational documentation.

## Runtime components

```text
Browser -> local Vite (React, localhost:5173)
        -> Supabase Auth
        -> Node API (Express)
             -> youtube_manager tables (Supabase PostgreSQL)
             -> Google OAuth / YouTube Data APIs via the channel's assigned proxy
             -> Cloudflare R2
Node scheduler -> YouTube uploads via the channel's assigned proxy
```

## Security boundaries

- Browser auth uses a Supabase user session only.
- The Node API verifies the Supabase JWT and resolves the authenticated user before processing requests.
- OAuth client secret, refresh/access tokens, R2 secrets, Supabase service-role key, and encryption keys stay in the Node backend environment.
- The OAuth table and proxy credentials are in `youtube_manager` and denied to browser roles.
- Every account, video, task, log, proxy, and stats operation verifies ownership in the Node API.
- RLS is enabled on every application table and rejects cross-user access.

## OAuth flow

1. The frontend requests `/api/youtube/oauth/start` from the Node API and receives a Google authorization URL. When Chrome is available, the Accounts page instead calls `POST /api/youtube/oauth/chrome` with the selected saved Chrome profile (including its proxy/cookies) so both adding and reconnecting reuse an already signed-in Google profile; if no profile is selected the channel's profile or `quick-google` can be used as fallback. The Node API creates the same authorization URL and opens a normal Chrome window so consent completes in a regular browser window.
2. The Node API creates a random, one-use state value; only its hash, user ID, and ten-minute expiry are stored server-side.
3. Google redirects to `/api/youtube/oauth/callback`. The Node API consumes the state once, exchanges the code, verifies the OpenID Connect subject, and encrypts the access and refresh tokens.
4. `channels.list(mine=true)` is paginated, and every channel actually returned is upserted into `youtube_manager.yt_accounts` with its `oauth_connection_id`.
5. One OAuth connection can therefore own multiple channel records; a user's separate Google identities are kept separate as well. The Chrome flow only changes where consent is completed: the callback, token storage, and channel sync are identical. When Chrome reaches the frontend `/accounts?oauth=…` redirect, the Accounts page shows the result; use Refresh channels in the main tab to load the updated connection.

The consent request asks only for `openid`, `email`, `profile`, `youtube.upload`, `youtube.readonly`, and `yt-analytics.readonly`. Read-only YouTube scopes cover channel metadata and comment/statistics reads; no comment write/moderation scope is requested.

The Google sign-in/consent screen selects a Google identity; it is not a guaranteed YouTube Brand Account/channel picker. YouTube Data API `channels.list` with `mine=true` returns channels owned by the authenticated user, and the app only displays channels returned by that API. Brand Account or delegated channels are not assumed to be available: verify the actual channel list for each production account and ensure the Google identity has the required YouTube access before reconnecting. See the [channels.list reference](https://developers.google.com/youtube/data/reference/rest/v3/channels/list).

Refreshing reuses each connection's encrypted refresh token and preserves it when Google omits a replacement. `invalid_grant` marks the connection and its channels as requiring authorization again. Channel status checks verify that the channel is still returned for that OAuth identity. Removing one channel leaves a shared connection intact; removing its final channel revokes the Google token and deletes the connection.

OAuth sign-in and the initial callback run directly, before a channel/proxy association is available. After a channel is linked, its optional unique proxy is used for backend token refreshes and YouTube Data API/upload calls. Proxy credentials are encrypted and never returned to the frontend. Supported proxy protocols are HTTP and HTTPS.

## Upload flow

1. The browser creates a video metadata record and receives a Node API-authorized R2 upload URL.
2. The browser uploads the file to R2.
3. The single Node scheduler claims eligible tasks and streams the R2 object to YouTube.
4. Status and error information are written to upload tasks and logs. An expired or revoked Google authorization marks the connection and channels as `reauth_required`, fails the task immediately, and can be retried from the Upload tasks page after reconnecting.

## Analytics

YouTube Data API synchronization collects channel and video metadata/comments. Analytics access is authorized and can be extended to record watch-time and subscriber metrics into `yt_video_stats`.
