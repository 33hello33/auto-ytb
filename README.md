# YouTube Multi-Account Manager

A multi-channel YouTube management application with a React frontend, a Node API/scheduler, and Supabase Auth/PostgreSQL.

## Local setup

1. Apply `supabase/migrations` in numerical order to your Supabase project.
2. Configure and run the Node backend using `backend/.env.example` and the instructions in `docs/DEPLOYMENT.md`.
3. Copy `frontend/.env.example` to `frontend/.env` and fill in the Supabase URL, publishable/anon key, and Node API base URL.
4. Install dependencies: `npm install`.
5. Run `npm run dev` from the repository root to start the Node backend (port 3001) and the frontend together.
6. Open `http://localhost:5173`. With `LOCAL_AUTH=true` (already set in `backend/.env`) there is no email sign-in: the API acts as your owner Supabase user. Pin it with `LOCAL_USER_EMAIL` if the backend logs a different account at startup.
7. Open **Settings** in the app to enter Google OAuth and R2 credentials (or keep them in `backend/.env`). Apply migration `009` first so the encrypted settings table exists. Add a YouTube account, then use **Sync stats** on the Accounts page to load channel video statistics into the Dashboard.

Use `npm run dev:backend` or `npm run dev:frontend` to start only one side.

See `docs/` for architecture, database, deployment, and implementation planning.

## Security

Google OAuth, token encryption, Supabase service-role, and R2 secrets belong in Node backend environment variables, never in the frontend `.env`. The `youtube_manager` database schema uses RLS, and browser-facing policies deny direct access to token and proxy credential tables.
