create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;
create extension if not exists supabase_vault with schema vault;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'youtube-upload-worker') then
    perform cron.unschedule('youtube-upload-worker');
  end if;
end;
$$;

select cron.schedule(
  'youtube-upload-worker',
  '* * * * *',
  $job$
    with worker_secrets as (
      select
        max(decrypted_secret) filter (where name = 'youtube_worker_url') as worker_url,
        max(decrypted_secret) filter (where name = 'youtube_worker_secret') as worker_secret
      from vault.decrypted_secrets
      where name in ('youtube_worker_url', 'youtube_worker_secret')
    )
    select net.http_post(
      url := worker_secrets.worker_url,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-worker-secret', worker_secrets.worker_secret
      ),
      body := '{}'::jsonb
    )
    from worker_secrets
    where worker_url is not null and worker_secret is not null;
  $job$
);
