create table if not exists youtube_manager.yt_videos (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  description text,
  file_name text,
  file_path text,
  file_size bigint check (file_size is null or file_size >= 0),
  mime_type text,
  thumbnail_path text,
  duration integer check (duration is null or duration >= 0),
  tags jsonb not null default '[]'::jsonb,
  category_id text,
  created_at timestamptz not null default now()
);

create table if not exists youtube_manager.yt_upload_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references youtube_manager.yt_accounts(id) on delete cascade,
  video_id uuid not null references youtube_manager.yt_videos(id) on delete cascade,
  title text not null,
  description text,
  tags jsonb not null default '[]'::jsonb,
  category_id text,
  privacy_status text not null default 'private' check (privacy_status in ('private','unlisted','public')),
  scheduled_at timestamptz,
  status text not null default 'pending' check (status in ('pending','processing','uploading','completed','failed','cancelled')),
  youtube_video_id text,
  uploaded_at timestamptz,
  retry_count integer not null default 0 check (retry_count >= 0),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists youtube_manager.yt_upload_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid references youtube_manager.yt_upload_tasks(id) on delete cascade,
  account_id uuid references youtube_manager.yt_accounts(id) on delete cascade,
  level text not null default 'info' check (level in ('debug','info','warn','error')),
  message text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists yt_videos_user_idx on youtube_manager.yt_videos(user_id);
create index if not exists yt_videos_created_idx on youtube_manager.yt_videos(created_at desc);
create index if not exists yt_upload_tasks_user_idx on youtube_manager.yt_upload_tasks(user_id);
create index if not exists yt_upload_tasks_account_idx on youtube_manager.yt_upload_tasks(account_id);
create index if not exists yt_upload_tasks_video_idx on youtube_manager.yt_upload_tasks(video_id);
create index if not exists yt_upload_tasks_status_idx on youtube_manager.yt_upload_tasks(status);
create index if not exists yt_upload_tasks_scheduled_idx on youtube_manager.yt_upload_tasks(scheduled_at);
create index if not exists yt_upload_tasks_status_schedule_idx on youtube_manager.yt_upload_tasks(status, scheduled_at);
create index if not exists yt_upload_logs_user_idx on youtube_manager.yt_upload_logs(user_id);
create index if not exists yt_upload_logs_task_idx on youtube_manager.yt_upload_logs(task_id);
create index if not exists yt_upload_logs_created_idx on youtube_manager.yt_upload_logs(created_at desc);
