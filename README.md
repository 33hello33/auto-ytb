# YouTube Multi-Account Manager

A multi-channel YouTube management application with a local React frontend and Supabase Edge Functions for API and background work.

## Local setup

1. Apply `supabase/migrations` in numerical order to your Supabase project.
2. Deploy the Edge Functions: `supabase functions deploy api` and `supabase functions deploy upload-worker`.
3. Configure Edge Function secrets as described in `docs/DEPLOYMENT.md`.
4. Copy `frontend/.env.example` to `frontend/.env` and fill in the Supabase URL, publishable/anon key, and Functions URL.
5. Install dependencies: `npm install`.
6. Run the local frontend: `npm run dev`.
7. Open `http://localhost:5173`.

See `docs/` for architecture, database, deployment, and implementation planning.

## Security

Google OAuth, token encryption, Supabase service-role, R2, and worker secrets belong in Supabase Edge Function secrets, never in the frontend `.env`. The `youtube_manager` database schema uses RLS, and browser-facing policies deny direct access to token and proxy credential tables.
