-- Multiple Google OAuth clients (one per Google Cloud project) and per-connection client selection.

create table if not exists youtube_manager.yt_oauth_clients (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  client_id text not null,
  client_secret_encrypted text not null,
  redirect_uri text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, client_id)
);

create index if not exists yt_oauth_clients_user_idx
  on youtube_manager.yt_oauth_clients(user_id);

alter table youtube_manager.yt_oauth_connections
  add column if not exists oauth_client_id uuid
  references youtube_manager.yt_oauth_clients(id) on delete set null;

alter table youtube_manager.yt_oauth_states
  add column if not exists google_client_id uuid
  references youtube_manager.yt_oauth_clients(id) on delete set null;

drop trigger if exists yt_oauth_clients_updated_at on youtube_manager.yt_oauth_clients;
create trigger yt_oauth_clients_updated_at before update on youtube_manager.yt_oauth_clients
for each row execute function youtube_manager.set_updated_at();

alter table youtube_manager.yt_oauth_clients enable row level security;

create policy yt_oauth_clients_owner on youtube_manager.yt_oauth_clients
  for all to authenticated using (false) with check (false);

revoke all on youtube_manager.yt_oauth_clients from anon, authenticated;
grant all on youtube_manager.yt_oauth_clients to service_role;
grant all on youtube_manager.yt_oauth_connections to service_role;
grant all on youtube_manager.yt_oauth_states to service_role;
