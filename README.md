# YouTube Multi-Account Manager

A multi-channel YouTube management application with a React frontend, a Node API/scheduler, and Supabase Auth/PostgreSQL.

## Local setup

1. Apply `supabase/migrations` in numerical order to your Supabase project.
2. Configure and run the Node backend using `backend/.env.example` and the instructions in `docs/DEPLOYMENT.md`.
3. Copy `frontend/.env.example` to `frontend/.env` and fill in the Supabase URL, publishable/anon key, and Node API base URL.
5. Install dependencies: `npm install`.
6. Run the Node backend in one terminal: `npm run dev --workspace backend`.
7. Run the frontend in another terminal: `npm run dev --workspace frontend`.
8. Open `http://localhost:5173`.

See `docs/` for architecture, database, deployment, and implementation planning.

## Security

Google OAuth, token encryption, Supabase service-role, and R2 secrets belong in Node backend environment variables, never in the frontend `.env`. The `youtube_manager` database schema uses RLS, and browser-facing policies deny direct access to token and proxy credential tables.
