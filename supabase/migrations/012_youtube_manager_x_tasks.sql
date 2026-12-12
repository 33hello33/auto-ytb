-- Scheduled X (Twitter) post tasks executed through the account's Chromium profile.

create table if not exists youtube_manager.yt_x_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id uuid not null references youtube_manager.yt_x_accounts(id) on delete cascade,
  content text not null default '',
  video_id uuid references youtube_manager.yt_videos(id) on delete set null,
  scheduled_at timestamptz,
  status text not null default 'pending'
    check (status in ('pending','processing','posting','completed','failed','cancelled')),
  tweet_url text,
  posted_at timestamptz,
  retry_count integer not null default 0 check (retry_count >= 0),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists yt_x_tasks_user_idx on youtube_manager.yt_x_tasks(user_id);
create index if not exists yt_x_tasks_account_idx on youtube_manager.yt_x_tasks(x_account_id);
create index if not exists yt_x_tasks_status_idx on youtube_manager.yt_x_tasks(status);
create index if not exists yt_x_tasks_status_schedule_idx on youtube_manager.yt_x_tasks(status, scheduled_at);

drop trigger if exists yt_x_tasks_updated_at on youtube_manager.yt_x_tasks;
create trigger yt_x_tasks_updated_at before update on youtube_manager.yt_x_tasks
for each row execute function youtube_manager.set_updated_at();

alter table youtube_manager.yt_x_tasks enable row level security;

create policy yt_x_tasks_owner on youtube_manager.yt_x_tasks
  for all to authenticated using (false) with check (false);

revoke all on youtube_manager.yt_x_tasks from anon, authenticated;
grant all on youtube_manager.yt_x_tasks to service_role;
