create schema if not exists youtube_manager;

create table if not exists youtube_manager.yt_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  channel_id text not null,
  channel_title text,
  channel_description text,
  channel_thumbnail text,
  custom_url text,
  country text,
  default_language text,
  status text not null default 'disconnected',
  auto_upload boolean not null default false,
  last_sync_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, channel_id)
);

create table if not exists youtube_manager.yt_oauth_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  google_subject text not null,
  encrypted_access_token text not null,
  encrypted_refresh_token text,
  token_expiry timestamptz,
  scopes text[] not null default '{}',
  status text not null default 'connected',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, google_subject)
);

create table if not exists youtube_manager.yt_proxies (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  proxy_type text not null,
  host text not null,
  port integer not null check (port between 1 and 65535),
  username_encrypted text,
  password_encrypted text,
  country text,
  status text not null default 'inactive',
  last_checked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists yt_accounts_user_idx on youtube_manager.yt_accounts(user_id);
create index if not exists yt_accounts_status_idx on youtube_manager.yt_accounts(status);
create index if not exists yt_accounts_last_sync_idx on youtube_manager.yt_accounts(last_sync_at);
create index if not exists yt_oauth_user_idx on youtube_manager.yt_oauth_connections(user_id);
create index if not exists yt_oauth_status_idx on youtube_manager.yt_oauth_connections(status);
create index if not exists yt_proxies_user_idx on youtube_manager.yt_proxies(user_id);
create index if not exists yt_proxies_status_idx on youtube_manager.yt_proxies(status);
