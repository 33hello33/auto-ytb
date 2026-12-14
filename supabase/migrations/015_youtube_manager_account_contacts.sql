-- Contact details and dead flags shown in the account table.

alter table youtube_manager.yt_accounts
  add column if not exists email text,
  add column if not exists phone text,
  add column if not exists is_dead boolean not null default false;

alter table youtube_manager.yt_x_accounts
  add column if not exists phone text,
  add column if not exists is_dead boolean not null default false;

create index if not exists yt_accounts_dead_idx
  on youtube_manager.yt_accounts(user_id, is_dead);
create index if not exists yt_x_accounts_dead_idx
  on youtube_manager.yt_x_accounts(user_id, is_dead);
