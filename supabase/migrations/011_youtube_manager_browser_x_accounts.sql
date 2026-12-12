-- Live Chromium profiles (Google/Gmail login, arbitrary browsing) and X accounts.

create table if not exists youtube_manager.yt_browser_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  kind text not null default 'google',
  profile_key text not null,
  start_url text,
  proxy_id uuid references youtube_manager.yt_proxies(id) on delete set null,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists youtube_manager.yt_x_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  handle text not null,
  email text,
  display_name text,
  password_encrypted text,
  email_password_encrypted text,
  proxy_id uuid references youtube_manager.yt_proxies(id) on delete set null,
  status text not null default 'active',
  notes text,
  last_opened_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists yt_browser_profiles_key_unique_idx
  on youtube_manager.yt_browser_profiles(user_id, profile_key);
create index if not exists yt_browser_profiles_user_idx
  on youtube_manager.yt_browser_profiles(user_id);

create unique index if not exists yt_x_accounts_handle_unique_idx
  on youtube_manager.yt_x_accounts(user_id, lower(handle));
create unique index if not exists yt_x_accounts_proxy_unique_idx
  on youtube_manager.yt_x_accounts(proxy_id)
  where proxy_id is not null;
create index if not exists yt_x_accounts_user_idx
  on youtube_manager.yt_x_accounts(user_id);

drop trigger if exists yt_browser_profiles_updated_at on youtube_manager.yt_browser_profiles;
create trigger yt_browser_profiles_updated_at before update on youtube_manager.yt_browser_profiles
for each row execute function youtube_manager.set_updated_at();

drop trigger if exists yt_x_accounts_updated_at on youtube_manager.yt_x_accounts;
create trigger yt_x_accounts_updated_at before update on youtube_manager.yt_x_accounts
for each row execute function youtube_manager.set_updated_at();

alter table youtube_manager.yt_browser_profiles enable row level security;
alter table youtube_manager.yt_x_accounts enable row level security;

create policy yt_browser_profiles_owner on youtube_manager.yt_browser_profiles
  for all to authenticated using (false) with check (false);
create policy yt_x_accounts_owner on youtube_manager.yt_x_accounts
  for all to authenticated using (false) with check (false);

revoke all on youtube_manager.yt_browser_profiles from anon, authenticated;
revoke all on youtube_manager.yt_x_accounts from anon, authenticated;
grant all on youtube_manager.yt_browser_profiles to service_role;
grant all on youtube_manager.yt_x_accounts to service_role;
