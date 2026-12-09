alter table youtube_manager.yt_accounts
  add column if not exists proxy_id uuid
  references youtube_manager.yt_proxies(id) on delete set null;

create unique index if not exists yt_accounts_proxy_unique_idx
  on youtube_manager.yt_accounts(proxy_id)
  where proxy_id is not null;

do $$
begin
  if to_regclass('cron.job') is not null then
    if exists (select 1 from cron.job where jobname = 'youtube-upload-worker') then
      perform cron.unschedule('youtube-upload-worker');
    end if;
  end if;
end;
$$;
