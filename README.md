# YouTube Multi-Account Manager

A multi-channel YouTube management application with a React frontend, a Node API/scheduler, and Supabase Auth/PostgreSQL.

## Local setup

1. Apply `supabase/migrations` in numerical order to your Supabase project.
2. Configure and run the Node backend using `backend/.env.example` and the instructions in `docs/DEPLOYMENT.md`.
3. Copy `frontend/.env.example` to `frontend/.env` and fill in the Supabase URL, publishable/anon key, and Node API base URL.
4. Install dependencies: `npm install`.
5. Run `npm run dev` from the repository root to start the Node backend (port 3001) and the frontend together.
6. Open `http://localhost:5173`. With `LOCAL_AUTH=true` (already set in `backend/.env`) there is no email sign-in: the API acts as your owner Supabase user. Pin it with `LOCAL_USER_EMAIL` if the backend logs a different account at startup.
7. Open **Settings** in the app to enter Google OAuth and R2 credentials (or keep them in `backend/.env`). Apply migration `009` first so the encrypted settings table exists. Add a YouTube account, then use **Sync stats** on the Accounts page — or **Sync tất cả kênh** on the Dashboard — to load channel video statistics into the Dashboard.
8. Apply migrations `011`, `012`, `013`, and `014`. The **Chromium** tab is for manual work such as signing in to Google or creating a Gmail account through a SOCKS5 (or HTTP/HTTPS) proxy. On the Accounts page, **Add YouTube account** opens the Google consent screen inside the selected Chromium profile (default `quick-google`, or a saved profile) so the Google account already signed in there can be linked; if Chrome/Chromium is unavailable it falls back to the normal browser redirect. Profiles keep their cookies so the same Gmail can be reused for TikTok, X, Facebook, and so on. Use **Mở Chrome thường** / **Chrome thường** to launch a profile as plain Chrome without live view or remote debugging — preferable for manual sign-ups such as creating an X account. Proxies can be edited from **Ytb Accounts** or **X accounts**; country must be a 2-letter ISO code so the backend matches timezone and language to the proxy location.
9. **Settings → Google OAuth clients** lets you add one OAuth client per Google Cloud project. One client can authorize many Google accounts; add more clients only when you need separate YouTube API quotas. Pick a client on the Accounts page when adding a channel. YouTube API calls and uploads support HTTP/HTTPS/SOCKS5 proxies.
10. Configure X API OAuth in **Settings** (`X_CLIENT_ID`, `X_CLIENT_SECRET`, `X_REDIRECT_URI`). The **X accounts** tab connects each X account via OAuth 2.0. In **Upload tasks**, choose the X platform to schedule posts; the backend posts them with the X API using the account's token and assigned proxy — Chromium is not opened.

`backend/.env` may set `CHROME_PATH` if Chrome/Edge is not auto-detected. On desktop OSes the browser opens a visible Chrome window by default (less likely to be blocked by Google sign-in); set `BROWSER_HEADLESS=true` on a headless server. The in-app live view works in both modes.

Use `npm run dev:backend` or `npm run dev:frontend` to start only one side.

See `docs/` for architecture, database, deployment, and implementation planning.

## Security

Google OAuth, token encryption, Supabase service-role, and R2 secrets belong in Node backend environment variables, never in the frontend `.env`. The `youtube_manager` database schema uses RLS, and browser-facing policies deny direct access to token and proxy credential tables.
