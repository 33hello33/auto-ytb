# Deployment

## Supabase

1. Create a Supabase project.
2. Apply the numbered migration SQL files in Supabase SQL Editor order.
3. Keep the `youtube_manager` schema private; the Node backend uses the service-role key for server-side access.
4. Record the project URL and publishable key for Supabase Auth. Keep the service-role key out of frontend configuration.

## Node backend

Configure the Node API environment using `backend/.env.example` locally, or set equivalent secrets in the backend hosting provider. Required values include:

- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI`
- `TOKEN_ENCRYPTION_KEY` (32-byte base64 or 64 hex characters)
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`
- `FRONTEND_URL`
- `SCHEDULER_ENABLED=true` on exactly one backend instance
- `LOCAL_AUTH=true` for the single-user local mode described below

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

4. Configure the OAuth client ID and secret as Node backend secrets. Do not put either value in `frontend/.env`.

The app requests only `openid`, `email`, `profile`, `https://www.googleapis.com/auth/youtube.upload`, `https://www.googleapis.com/auth/youtube.readonly`, `https://www.googleapis.com/auth/youtube.force-ssl`, and `https://www.googleapis.com/auth/yt-analytics.readonly`. The `youtube.force-ssl` scope is required to read and reply to comments; channels connected before it was added return `403 insufficientPermissions` until you reconnect them from the Accounts page. YouTube's Google consent flow selects an identity, not a guaranteed Brand Account/channel. After consent, the app records only channels actually returned by `channels.list(mine=true)`; check the actual response with the intended Google identity and its channel access.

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

After adding a YouTube account, use **Sync stats** on the Accounts page to fetch video statistics and comments for that channel; the Dashboard reads them from `/api/stats`.

## Production checklist

- Rotate secrets outside source control.
- Use HTTPS everywhere.
- Set a strong `TOKEN_ENCRYPTION_KEY` (32-byte base64 or 64 hex characters).
- Keep service-role, Google OAuth, token encryption, and R2 credentials in Node backend secrets, never in the frontend.
- Run migrations before enabling traffic.
- Migration `008` unschedules the Supabase upload cron. Do not deploy the legacy Edge `api` or `upload-worker`; run one Node scheduler instance to avoid duplicate uploads.
- Channel proxies support HTTP/HTTPS and apply only to backend YouTube API/token-refresh/upload calls after assignment. Browser Google sign-in and the initial OAuth callback are direct.
