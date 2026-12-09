# Deployment

## Supabase

1. Create a Supabase project.
2. Apply the numbered migration SQL files in Supabase SQL Editor order.
3. Add `youtube_manager` to the Supabase API exposed schemas so Edge Functions can access it. The migrations grant schema/table access only to `service_role`, not browser roles.
4. Record the project URL and publishable key for the local frontend. Keep the service-role key out of frontend configuration.

## Supabase Edge Functions

Apply the numbered SQL migration files in `supabase/migrations` in Supabase SQL Editor order. Then install the Supabase CLI and link the project to deploy Edge Functions:

```powershell
supabase link --project-ref YOUR_PROJECT_REF
supabase functions deploy api
supabase functions deploy upload-worker
```

## Google OAuth

1. In the Google Cloud project, enable **YouTube Data API v3** and **YouTube Analytics API**.
2. Configure the OAuth consent screen and create an OAuth client ID of type **Web application**.
3. Add this exact authorized redirect URI to that OAuth client:

   ```text
   https://YOUR_PROJECT_REF.supabase.co/functions/v1/api/youtube/oauth/callback
   ```

4. Configure the OAuth client ID and secret as Supabase Edge Function secrets as described below. Do not put either value in `frontend/.env`.

The app requests only `openid`, `email`, `profile`, `https://www.googleapis.com/auth/youtube.upload`, `https://www.googleapis.com/auth/youtube.readonly`, and `https://www.googleapis.com/auth/yt-analytics.readonly`. YouTube's Google consent flow selects an identity, not a guaranteed Brand Account/channel. After consent, the app records only channels actually returned by `channels.list(mine=true)`; check the actual response with the intended Google identity and its channel access.

Set these Edge Function secrets; none belong in the frontend `.env`:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `TOKEN_ENCRYPTION_KEY` (32-byte base64 or 64 hex characters)
- `R2_ACCOUNT_ID`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET_NAME`
- `R2_REGION` (usually `auto`)
- `FRONTEND_URL` (for example `http://localhost:5173`)
- `WORKER_SECRET` (a long random secret)

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided by the Supabase Edge Runtime. If your project/runtime does not provide them, add them as Edge Function secrets. Do not copy the service-role key into the frontend.

Add `http://localhost:5173` to Supabase Auth's allowed redirect URLs for local sign-in.

Migration `005_youtube_manager_upload_cron.sql` schedules the worker once per minute. It does nothing until both Vault secrets exist. After applying migrations, create these secrets in Supabase Vault (SQL Editor). Replace the project ref and worker secret with your actual values; do not put the worker secret in frontend configuration:

```sql
select vault.create_secret(
  'https://YOUR_PROJECT_REF.supabase.co/functions/v1/upload-worker',
  'youtube_worker_url'
);
select vault.create_secret('YOUR_WORKER_SECRET', 'youtube_worker_secret');
```

## Cloudflare R2

1. Create a private R2 bucket.
2. Add an access key and secret with object read/write permissions.
3. Configure bucket CORS to allow `http://localhost:5173` to `PUT` objects with the `Content-Type` header.
4. Videos should remain private; the browser receives short-lived signed URLs from the Edge Function.

The Edge upload worker streams an R2 object through a YouTube resumable-upload session. Supabase Edge Functions have execution and resource limits, so very large videos or slow connections may require a dedicated external worker instead.

## Local frontend

1. Copy `frontend/.env.example` to `frontend/.env`.
2. Set `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `VITE_SUPABASE_FUNCTION_URL` (the project URL ending in `/functions/v1/api`).
3. Run `npm run dev` from the repository root.
4. Run `npm run build` to create `frontend/dist`.

## Production checklist

- Rotate secrets outside source control.
- Use HTTPS everywhere.
- Set a strong `TOKEN_ENCRYPTION_KEY` (32-byte base64 or 64 hex characters).
- Keep service-role and R2 credentials in Edge Function secrets, never in the frontend.
- Run migrations before enabling traffic.
- Keep the cron job enabled only once per project; the worker safely claims tasks before processing.
