import { table } from './supabase.js';
import { config } from './config.js';
import { decryptSecret } from './crypto.js';
import { oauthClient, youtubeClient, resolveGoogleCredentials } from './oauth.js';
import { getObject } from './r2.js';
import { proxyForAccount } from './proxy.js';
import { postXTask } from './xApi.js';

async function log(task, level, message, details = {}) {
  await table('yt_upload_logs').insert({
    user_id: task.user_id,
    task_id: task.id,
    account_id: task.account_id,
    level,
    message,
    details
  });
}

async function processTask(task) {
  await table('yt_upload_tasks').update({ status: 'processing', updated_at: new Date().toISOString() }).eq('id', task.id).eq('status', 'pending');
  await log(task, 'info', 'Upload task claimed');

  const [{ data: video, error: videoError }, { data: account, error: accountError }] = await Promise.all([
    table('yt_videos').select('*').eq('id', task.video_id).eq('user_id', task.user_id).single(),
    table('yt_accounts').select('*').eq('id', task.account_id).eq('user_id', task.user_id).single(),
  ]);

  if (videoError || accountError || !video || !account) {
    throw new Error('Task ownership or required account data is missing');
  }

  let connection;
  if (account.oauth_connection_id) {
    const result = await table('yt_oauth_connections').select('*')
      .eq('id', account.oauth_connection_id).eq('user_id', task.user_id).maybeSingle();
    if (result.error) throw result.error;
    connection = result.data;
  } else {
    const result = await table('yt_oauth_connections').select('*').eq('user_id', task.user_id);
    if (result.error) throw result.error;
    if (result.data?.length === 1) connection = result.data[0];
  }
  if (!connection) throw new Error('OAuth connection for the selected channel is missing');

  const proxy = await proxyForAccount(account, task.user_id);
  const refreshToken = decryptSecret(connection.encrypted_refresh_token);
  if (!refreshToken) throw new Error('Google refresh token is missing');
  const credentials = await resolveGoogleCredentials({ userId: task.user_id, clientRowId: connection.oauth_client_id });
  const client = oauthClient(proxy?.url, credentials);
  client.setCredentials({ refresh_token: refreshToken });
  const object = await getObject(video.file_path);
  const youtube = youtubeClient(client, proxy?.url);

  await table('yt_upload_tasks').update({ status: 'uploading', updated_at: new Date().toISOString() }).eq('id', task.id);
  await log(task, 'info', 'Starting YouTube upload');

  const response = await youtube.videos.insert({
    part: ['snippet', 'status'],
    notifySubscribers: false,
    requestBody: {
      snippet: { title: task.title, description: task.description || '', tags: task.tags || [], categoryId: task.category_id || '22' },
      // Publish immediately as public and not made for kids. YouTube decides age
      // restrictions itself; the Data API cannot set ytRating on upload.
      status: {
        privacyStatus: 'public',
        selfDeclaredMadeForKids: false
      }
    },
    media: { mimeType: video.mime_type || 'video/*', body: object.Body }
  });

  await table('yt_upload_tasks').update({
    status: 'completed', youtube_video_id: response.data.id, uploaded_at: new Date().toISOString(), updated_at: new Date().toISOString()
  }).eq('id', task.id);
  if (proxy) {
    const { error: proxyError } = await table('yt_proxies').update({
      status: 'active',
      last_checked_at: new Date().toISOString()
    }).eq('id', proxy.id).eq('user_id', task.user_id);
    if (proxyError) throw proxyError;
  }
  await log(task, 'info', 'YouTube upload completed', { youtubeVideoId: response.data.id });
}

async function pollYoutubeTasks() {
  const now = new Date().toISOString();
  const { data: tasks, error } = await table('yt_upload_tasks')
    .select('*')
    .eq('status', 'pending')
    .or(`scheduled_at.is.null,scheduled_at.lte.${now}`)
    .limit(10);
  if (error) throw error;

  for (const task of tasks || []) {
    try { await processTask(task); }
    catch (error) {
      const retryCount = task.retry_count + 1;
      await table('yt_upload_tasks').update({
        status: retryCount >= 3 ? 'failed' : 'pending',
        retry_count: retryCount,
        last_error: error.message,
        updated_at: new Date().toISOString()
      }).eq('id', task.id);
      await log(task, 'error', 'Upload failed', { message: error.message, retryCount });
    }
  }
}

async function pollXTasks() {
  const now = new Date().toISOString();
  const { data: tasks, error } = await table('yt_x_tasks')
    .select('*')
    .eq('status', 'pending')
    .or(`scheduled_at.is.null,scheduled_at.lte.${now}`)
    .order('created_at', { ascending: true })
    .limit(3);
  if (error) throw error;

  for (const task of tasks || []) {
    const { data: claimed, error: claimError } = await table('yt_x_tasks')
      .update({ status: 'processing', updated_at: new Date().toISOString() })
      .eq('id', task.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();
    if (claimError) throw claimError;
    if (!claimed) continue;

    try {
      await postXTask(task);
      await table('yt_x_tasks').update({
        status: 'completed',
        posted_at: new Date().toISOString(),
        last_error: null,
        updated_at: new Date().toISOString()
      }).eq('id', task.id);
    } catch (error) {
      const retryCount = Number(task.retry_count || 0) + 1;
      await table('yt_x_tasks').update({
        status: retryCount >= 3 ? 'failed' : 'pending',
        retry_count: retryCount,
        last_error: error.message,
        updated_at: new Date().toISOString()
      }).eq('id', task.id);
    }
  }
}

async function poll() {
  await Promise.all([
    pollYoutubeTasks(),
    pollXTasks().catch(error => {
      // Migration 012 may not be applied yet; keep YouTube tasks running.
      if (!/yt_x_tasks/.test(error.message || '')) throw error;
    })
  ]);
}

export function startScheduler() {
  poll().catch(console.error);
  setInterval(() => poll().catch(console.error), config.schedulerIntervalMs);
  console.log(`Scheduler polling every ${config.schedulerIntervalMs}ms`);
}
