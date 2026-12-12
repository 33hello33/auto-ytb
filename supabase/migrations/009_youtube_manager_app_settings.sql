create table if not exists youtube_manager.yt_app_settings (
  name text primary key,
  value text not null,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

alter table youtube_manager.yt_app_settings enable row level security;

create policy yt_app_settings_deny on youtube_manager.yt_app_settings
  for all to authenticated using (false) with check (false);

revoke all on youtube_manager.yt_app_settings from anon, authenticated;
grant usage on schema youtube_manager to service_role;
grant all on youtube_manager.yt_app_settings to service_role;
