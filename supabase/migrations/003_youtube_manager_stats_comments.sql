create table if not exists youtube_manager.yt_video_stats (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references youtube_manager.yt_accounts(id) on delete cascade,
  youtube_video_id text not null,
  view_count bigint not null default 0,
  like_count bigint not null default 0,
  comment_count bigint not null default 0,
  estimated_minutes_watched numeric,
  average_view_duration numeric,
  subscribers_gained bigint not null default 0,
  subscribers_lost bigint not null default 0,
  recorded_at timestamptz not null default now()
);

create table if not exists youtube_manager.yt_comments (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references youtube_manager.yt_accounts(id) on delete cascade,
  youtube_video_id text not null,
  comment_id text not null,
  author_name text,
  author_channel_id text,
  comment_text text,
  published_at timestamptz,
  updated_at timestamptz not null default now(),
  like_count integer not null default 0,
  moderation_status text,
  created_at timestamptz not null default now(),
  unique (account_id, comment_id)
);

create index if not exists yt_video_stats_account_video_idx on youtube_manager.yt_video_stats(account_id, youtube_video_id);
create index if not exists yt_video_stats_recorded_idx on youtube_manager.yt_video_stats(recorded_at desc);
create index if not exists yt_comments_account_video_idx on youtube_manager.yt_comments(account_id, youtube_video_id);
create index if not exists yt_comments_published_idx on youtube_manager.yt_comments(published_at desc);
