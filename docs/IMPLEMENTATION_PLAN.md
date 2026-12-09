# Implementation plan

## Phase 0 — Survey and setup

- Confirmed the workspace began empty, with no existing package manifest or React application.
- Proposed separate `frontend`, `backend`, and `supabase/migrations` structure to preserve the requested architecture.
- Environment variables and deployment boundaries are documented.

## Phase 1 — Database

- Create the `youtube_manager` schema and application tables.
- Add constraints, indexes, timestamps, RLS policies, and grants.
- Keep OAuth/proxy credentials encrypted and excluded from browser roles.

## Phase 2 — Backend core

- Node/Express API and authentication. Supabase JWT authentication middleware.
- Google OAuth start/callback with one-use state and token refresh.
- Channel synchronization linked to OAuth connections.
- Per-channel HTTP/HTTPS proxy routing for backend YouTube API, token-refresh, and upload calls.
- R2 presigned upload integration.
- Video, proxy, task, log, and analytics endpoints.

## Phase 3 — Worker and scheduler

- Node scheduler claims eligible tasks (Supabase Cron worker disabled by migration `008`).
- Execute YouTube resumable uploads through the channel's assigned proxy.
- Retry failed tasks with bounded retry count.
- Sync comments and analytics on a configurable interval.

## Phase 4 — Frontend

- Supabase sign-in.
- Account and OAuth connection management.
- Proxy creation, deletion, and per-channel assignment.
- Video library and upload scheduling.
- Task history and error logs.
- Analytics dashboard with Recharts.

## Phase 5 — Validation and deployment

- SQL migration validation.
- Backend tests for auth ownership checks and scheduler state transitions.
- Frontend build and Node backend smoke test.
- Document production configuration and launch checklist.
