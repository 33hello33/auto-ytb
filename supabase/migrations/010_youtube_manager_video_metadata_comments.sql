alter table youtube_manager.yt_video_stats
  add column if not exists video_title text,
  add column if not exists thumbnail_url text,
  add column if not exists published_at timestamptz,
  add column if not exists channel_id text;

alter table youtube_manager.yt_comments
  add column if not exists parent_comment_id text,
  add column if not exists is_channel_owner boolean not null default false;

create index if not exists yt_video_stats_video_idx
  on youtube_manager.yt_video_stats(youtube_video_id);

create index if not exists yt_comments_video_idx
  on youtube_manager.yt_comments(account_id, youtube_video_id, published_at desc);

grant usage on schema youtube_manager to service_role;
grant all on all tables in schema youtube_manager to service_role;
