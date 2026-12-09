alter table youtube_manager.yt_accounts
  add column if not exists oauth_connection_id uuid
  references youtube_manager.yt_oauth_connections(id) on delete set null;

update youtube_manager.yt_accounts as account
set oauth_connection_id = connection.id
from youtube_manager.yt_oauth_connections as connection
where account.user_id = connection.user_id
  and account.oauth_connection_id is null
  and (
    select count(*)
    from youtube_manager.yt_oauth_connections as user_connections
    where user_connections.user_id = account.user_id
  ) = 1;

create index if not exists yt_accounts_oauth_connection_idx
  on youtube_manager.yt_accounts(oauth_connection_id);

create table if not exists youtube_manager.yt_oauth_states (
  state_hash text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists yt_oauth_states_expiry_idx
  on youtube_manager.yt_oauth_states(expires_at);

alter table youtube_manager.yt_oauth_states enable row level security;
revoke all on youtube_manager.yt_oauth_states from anon, authenticated;
grant usage on schema youtube_manager to service_role;
grant all on youtube_manager.yt_oauth_states to service_role;
grant select, insert, update, delete on youtube_manager.yt_accounts to service_role;
