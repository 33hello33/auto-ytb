-- X API v2 OAuth 2.0 tokens for X accounts and one-use OAuth state rows.

alter table youtube_manager.yt_x_accounts
  add column if not exists x_user_id text,
  add column if not exists encrypted_access_token text,
  add column if not exists encrypted_refresh_token text,
  add column if not exists token_expiry timestamptz,
  add column if not exists scopes text[] not null default '{}';

create unique index if not exists yt_x_accounts_x_user_unique_idx
  on youtube_manager.yt_x_accounts(user_id, x_user_id)
  where x_user_id is not null;

create table if not exists youtube_manager.yt_x_oauth_states (
  state_hash text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id uuid references youtube_manager.yt_x_accounts(id) on delete cascade,
  code_verifier text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists yt_x_oauth_states_expiry_idx
  on youtube_manager.yt_x_oauth_states(expires_at);

alter table youtube_manager.yt_x_oauth_states enable row level security;

create policy yt_x_oauth_states_owner on youtube_manager.yt_x_oauth_states
  for all to authenticated using (false) with check (false);

revoke all on youtube_manager.yt_x_oauth_states from anon, authenticated;
grant all on youtube_manager.yt_x_oauth_states to service_role;
grant all on youtube_manager.yt_x_accounts to service_role;
