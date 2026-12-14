# Deployment

## Supabase

1. Create a Supabase project.
2. Apply the numbered migration SQL files in Supabase SQL Editor order.
3. Keep the `youtube_manager` schema private; the Node backend uses the service-role key for server-side access.
4. Record the project URL and publishable key for Supabase Auth. Keep the service-role key out of frontend configuration.

## Node backend

Configure the Node API environment using `backend/.env.example` locally, or set equivalent secrets in the backend hosting provider. Required values include:

- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` (optional fallback; additional clients can be stored in Settings)
- `X_CLIENT_ID`, `X_CLIENT_SECRET`, and `X_REDIRECT_URI` for X/Twitter API posting
- `TOKEN_ENCRYPTION_KEY` (32-byte base64 or 64 hex characters)
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`
- `FRONTEND_URL`
- `SCHEDULER_ENABLED=true` on exactly one backend instance
- `LOCAL_AUTH=true` for the single-user local mode described below
- `CHROME_PATH` (optional) pointing at Chrome/Chromium for the live browser tab; when unset the backend auto-detects Chrome and Edge
- `BROWSER_HEADLESS` (optional): defaults to a visible window on Windows/macOS and headless on Linux without a display; set `true` on headless servers

## Single-user local mode

The bundled frontend has no email sign-in. With `LOCAL_AUTH=true` in the backend environment, API requests without a bearer token are handled as the owner Supabase user:

- `LOCAL_USER_EMAIL` pins the owner explicitly when it is set.
- Otherwise the backend uses the user that owns `yt_accounts` rows, falling back to the most recently active Supabase Auth user. The chosen account is logged at startup.

This removes authentication for anyone who can reach the API, so only enable it on a machine you control; keep `LOCAL_AUTH=false` in production. With it disabled, the API requires a Supabase bearer token and the frontend will not render the workspace until a session exists.

## Google OAuth

1. In the Google Cloud project, enable **YouTube Data API v3** and **YouTube Analytics API**.
2. Configure the OAuth consent screen and create an OAuth client ID of type **Web application**.
3. Add this exact authorized redirect URI to that OAuth client:

   ```text
   https://YOUR_BACKEND_HOST/api/youtube/oauth/callback
   ```

4. Configure the OAuth client ID and secret as Node backend secrets, or add one or more clients in **Settings → Google OAuth clients**. Do not put either value in `frontend/.env`.

One Google OAuth client can authorize many Google accounts, so a single client is enough for multiple YouTube channels. The YouTube Data API quota is shared per Google Cloud project (an upload costs about 1,600 quota units of the 10,000 daily units). If you need more quota or isolation, create another Google Cloud project, add its OAuth client in Settings, and pick that client when adding a YouTube account on the Accounts page. Each OAuth connection remembers which client created it, and token refreshes use that client.

Apply migration `014` to enable multiple Google OAuth clients. The app requests `openid`, `email`, `profile`, `youtube.upload`, `youtube.readonly`, `youtube.force-ssl`, and `yt-analytics.readonly`. The `youtube.force-ssl` scope is required to read and reply to comments; channels connected before it was added return `403 insufficientPermissions` until you reconnect them from the Accounts page. YouTube's Google consent flow selects an identity, not a guaranteed Brand Account/channel. After consent, the app records only channels actually returned by `channels.list(mine=true)`; check the actual response with the intended Google identity and its channel access.

## Cloudflare R2

1. Create a private R2 bucket.
2. Add an access key and secret with object read/write permissions.
3. Configure bucket CORS to allow `http://localhost:5173` to `PUT` objects with the `Content-Type` header.
4. Videos should remain private; the browser receives short-lived signed URLs from the Node API.

The Node scheduler streams an R2 object through a YouTube resumable-upload session.

## Local frontend

1. Copy `frontend/.env.example` to `frontend/.env`.
2. Set `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `VITE_API_BASE_URL` (the deployed Node API origin, e.g. `https://api.example.com`; no `/api` suffix).
3. Run `npm run dev` from the repository root; it starts the Node API on port 3001 and the Vite dev server together.
4. Run `npm run build` to create `frontend/dist`.

The app's **Settings** page reports which backend integrations are configured (Supabase, Google OAuth, `TOKEN_ENCRYPTION_KEY`, and R2 storage). Google OAuth and R2 values can be entered there; secrets are encrypted with `TOKEN_ENCRYPTION_KEY` and stored in `youtube_manager.yt_app_settings` (migration `009`). Values in the backend environment are used when nothing is saved in the database, and `TOKEN_ENCRYPTION_KEY` must stay in the backend environment because it encrypts those secrets.

Optionally set `SETTINGS_ADMIN_EMAILS` to a comma-separated allowlist; when it is set, only those signed-in users can change integration settings.

After adding a YouTube account, use **Sync stats** on the Accounts page to fetch video statistics and comments for that channel; the Dashboard reads them from `/api/stats`. The Dashboard's **Sync tất cả kênh** button (`POST /api/accounts/sync-all`) syncs every channel sequentially and lists per-channel failures and warnings. Channels authorized before the `youtube.force-ssl` scope was added skip comment fetching and return a warning; reconnect them from Accounts to grant comment access.

## Live Chromium (Google/Gmail)

The **Chromium** tab runs a real Chrome/Chromium instance on the backend machine and streams it to the browser over a WebSocket. It is intended for manual work such as signing in to a Google account, creating a Gmail account, or completing phone/email verification.

- Profiles persist cookies and logins in `backend/.browser-profiles/<user>/<profile-key>`.
- Assign a proxy (HTTP, HTTPS, or SOCKS5) to a profile to route the whole browser through it. With credentials, the backend answers the proxy authentication challenge automatically.
- `BROWSER_HEADLESS=true` hides the desktop window; the default is a visible Chrome window on desktop OSes, which is less likely to be rejected by Google sign-in.
- Stop a session from the tab when finished; the profile folder remains for next time.
- Chrome is started as a normal browser process and the backend attaches over the DevTools protocol (`--remote-debugging-port`) instead of using `puppeteer.launch()`. Google rejects sign-in from launcher-started browsers with "This browser or app may not be secure"; a plain launch avoids those automation switches. `puppeteer-extra`'s stealth plugin still masks `navigator.webdriver` and other markers.
- If a sign-in is still rejected, close the Chrome window for that profile, try a different proxy exit IP, and retry. Google can also reject a profile based on the proxy IP or repeated failed attempts, which the app cannot override.
- When a proxy is assigned, target hostnames are resolved at the proxy: HTTP(S) proxies receive the hostname in `CONNECT`, and the SOCKS5 bridge resolves remotely, so Chrome never performs a local lookup. WebRTC is limited to proxied UDP (`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`), so the real IP does not leak. `--host-resolver-rules` is deliberately not used because Chrome shows an "unsupported command-line flag" infobar for it, which also makes Google sign-in more likely to be rejected. HTTP(S) and SOCKS5 credentials are terminated by the local bridge in `backend/src/proxyBridge.js`, so Chrome never receives them.
- When the proxy has a country set, the profile's timezone is aligned with that country so the clock matches the exit IP.
- The live browser is powerful: anyone who can reach the API can drive it. Keep `LOCAL_AUTH` on a trusted machine only and never expose the backend publicly without authentication.

## Account table

The **Bảng tài khoản** tab lists every YouTube channel and X account in one table: nick, email, phone, die flag, date added, published post count, and a **Mở Chromium** button.

- Email and phone save inline (blur or Enter). Google sign-in fills the email for newly connected channels; existing rows can be edited.
- **Die** marks an account as unusable. The Chromium button refuses to open a dead account until the flag is cleared.
- Published counts come from completed YouTube upload tasks and completed X post tasks.
- **Mở Chromium** reuses the account's persistent profile (`yt-<channel_id>` / `x-<handle>`) with its assigned proxy and opens the Chromium tab attached to that session.
- Apply migration `015` before using this tab.

## YouTube uploads

Every YouTube upload task publishes with `privacyStatus: public` and no `publishAt`, so the video goes live immediately, and with `selfDeclaredMadeForKids: false` ("Không, nội dung này không dành cho trẻ em").

The YouTube Data API does not expose the Studio-only **18+ age restriction** (`contentDetails.contentRating.ytRating`) or an instant premiere: `contentDetails` is not writable in `videos.insert`/`videos.update`, and premieres are live broadcasts. Set the age restriction per video in YouTube Studio after the upload (or automate Studio through a signed-in Chromium profile).

## X accounts and X OAuth

The **X accounts** tab stores X/Twitter accounts, optional encrypted passwords, and their proxy. Posting does **not** use Chromium: each account is connected once with X API v2 OAuth 2.0, and the backend posts with the stored user token.

1. Create an app in the X Developer Portal and enable **OAuth 2.0** (confidential client).
2. Add the exact callback URL shown in Settings (default `http://localhost:3001/api/x/oauth/callback`).
3. Enter the client ID and client secret in **Settings** or set `X_CLIENT_ID`, `X_CLIENT_SECRET`, and `X_REDIRECT_URI` in the backend environment.
4. In **X accounts**, click **Connect X API** and authorize the X account. The backend requests `tweet.read tweet.write users.read media offline.access`.

Access tokens last about two hours; the backend refreshes them automatically with the stored refresh token and rotates the refresh token when X returns a new one. If the user revokes access, the account status becomes `reauth_required` and must be reconnected. Tokens are encrypted with `TOKEN_ENCRYPTION_KEY`, and the assigned proxy (including SOCKS5) is used for X API requests.

Apply migrations `011`, `012`, and `013` before using these tabs.

## X post tasks

**Upload tasks** supports X in addition to YouTube. An X task contains text, an optional video from the video library, and an optional schedule.

- The scheduler posts with X API v2: `POST /2/tweets`, plus chunked media upload (`/2/media/upload/initialize`, `/append`, `/finalize`, then status polling) when a video is attached.
- The account's OAuth token is refreshed automatically before each task; the assigned proxy is used for all X API calls.
- Video media is downloaded from R2 to a temporary file and removed afterwards. Without R2 storage configured, use text-only X tasks.
- Tasks retry up to three times; read `last_error` when X rejects a post (rate limit, media limits, expired access, or over-length text).
- X API plan limits apply (see your X Developer plan); a 403/429 from X is stored on the task.

## Production checklist

- Rotate secrets outside source control.
- Use HTTPS everywhere.
- Set a strong `TOKEN_ENCRYPTION_KEY` (32-byte base64 or 64 hex characters).
- Keep service-role, Google OAuth, token encryption, and R2 credentials in Node backend secrets, never in the frontend.
- Run migrations before enabling traffic.
- Migration `008` unschedules the Supabase upload cron. Do not deploy the legacy Edge `api` or `upload-worker`; run one Node scheduler instance to avoid duplicate uploads.
- Proxies can be HTTP, HTTPS, or SOCKS5. YouTube channels use the assigned proxy for backend YouTube API/token-refresh/upload calls; browser Google sign-in and the initial OAuth callback are direct. The Chromium tab and X API posting also use their assigned proxies.
