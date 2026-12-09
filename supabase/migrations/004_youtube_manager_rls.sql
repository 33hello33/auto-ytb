create or replace function youtube_manager.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger yt_accounts_updated_at before update on youtube_manager.yt_accounts
for each row execute function youtube_manager.set_updated_at();
create trigger yt_oauth_updated_at before update on youtube_manager.yt_oauth_connections
for each row execute function youtube_manager.set_updated_at();
create trigger yt_upload_tasks_updated_at before update on youtube_manager.yt_upload_tasks
for each row execute function youtube_manager.set_updated_at();
create trigger yt_comments_updated_at before update on youtube_manager.yt_comments
for each row execute function youtube_manager.set_updated_at();

alter table youtube_manager.yt_accounts enable row level security;
alter table youtube_manager.yt_oauth_connections enable row level security;
alter table youtube_manager.yt_proxies enable row level security;
alter table youtube_manager.yt_videos enable row level security;
alter table youtube_manager.yt_upload_tasks enable row level security;
alter table youtube_manager.yt_video_stats enable row level security;
alter table youtube_manager.yt_comments enable row level security;
alter table youtube_manager.yt_upload_logs enable row level security;

create policy yt_accounts_owner on youtube_manager.yt_accounts
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy yt_oauth_owner on youtube_manager.yt_oauth_connections
  for all to authenticated using (false) with check (false);
create policy yt_proxies_owner on youtube_manager.yt_proxies
  for all to authenticated using (false) with check (false);
create policy yt_videos_owner on youtube_manager.yt_videos
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy yt_upload_tasks_owner on youtube_manager.yt_upload_tasks
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy yt_upload_logs_owner on youtube_manager.yt_upload_logs
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy yt_video_stats_owner on youtube_manager.yt_video_stats
  for select to authenticated using (
    exists (select 1 from youtube_manager.yt_accounts a where a.id = account_id and a.user_id = auth.uid())
  );
create policy yt_comments_owner on youtube_manager.yt_comments
  for all to authenticated using (
    exists (select 1 from youtube_manager.yt_accounts a where a.id = account_id and a.user_id = auth.uid())
  ) with check (
    exists (select 1 from youtube_manager.yt_accounts a where a.id = account_id and a.user_id = auth.uid())
  );

revoke all on all tables in schema youtube_manager from anon, authenticated;
revoke all on schema youtube_manager from anon, authenticated;
grant usage on schema youtube_manager to service_role;
grant all on all tables in schema youtube_manager to service_role;
grant select, insert, update, delete on youtube_manager.yt_accounts to authenticated;
grant select, insert, update, delete on youtube_manager.yt_videos to authenticated;
grant select, insert, update, delete on youtube_manager.yt_upload_tasks to authenticated;
grant select on youtube_manager.yt_video_stats to authenticated;
grant select, insert, update, delete on youtube_manager.yt_comments to authenticated;
grant select on youtube_manager.yt_upload_logs to authenticated;
