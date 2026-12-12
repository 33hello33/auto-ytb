import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fetch, FormData, ProxyAgent } from 'undici';
import { config } from './config.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { table } from './supabase.js';
import { getObject } from './r2.js';
import { proxyForId } from './proxy.js';

const X_AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize';
const X_TOKEN_URL = process.env.X_TOKEN_URL || 'https://api.x.com/2/oauth2/token';
const X_API_BASE = process.env.X_API_BASE || 'https://api.x.com/2';
const X_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'media', 'offline.access'];
const CHUNK_SIZE = 4 * 1024 * 1024;

function hashState(state) {
  return crypto.createHash('sha256').update(state).digest('hex');
}

function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

async function xTokenRequest(params, dispatcher) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (config.xClientSecret) {
    const basic = `${encodeURIComponent(config.xClientId || '')}:${encodeURIComponent(config.xClientSecret)}`;
    headers.Authorization = `Basic ${Buffer.from(basic).toString('base64')}`;
  }
  const response = await fetch(X_TOKEN_URL, {
    method: 'POST',
    headers,
    body: params,
    signal: AbortSignal.timeout(30000),
    ...(dispatcher ? { dispatcher } : {})
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error_description || data.error || `X token request failed (${response.status})`);
    error.code = data.error || 'token_error';
    error.status = response.status;
    throw error;
  }
  return data;
}

async function xApiFetch(path, { method = 'GET', token, dispatcher, json, form, timeoutMs = 120000 } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let body;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form) {
    body = form;
  }
  const response = await fetch(`${X_API_BASE}${path}`, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
    ...(dispatcher ? { dispatcher } : {})
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!response.ok) {
    const detail = data?.detail || data?.title || data?.errors?.[0]?.message
      || data?.error_description || data?.error || text || `HTTP ${response.status}`;
    const error = new Error(`X API ${response.status}: ${detail}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

export async function createXOAuthRequest({ userId, accountId = null }) {
  const { error: cleanupError } = await table('yt_x_oauth_states')
    .delete()
    .lte('expires_at', new Date().toISOString());
  if (cleanupError) throw cleanupError;

  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  const { error } = await table('yt_x_oauth_states').insert({
    state_hash: hashState(state),
    user_id: userId,
    x_account_id: accountId || null,
    code_verifier: verifier,
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
  });
  if (error) throw error;

  const url = new URL(X_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.xClientId);
  url.searchParams.set('redirect_uri', config.xRedirectUri);
  url.searchParams.set('scope', X_SCOPES.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return { url: url.toString() };
}

export async function consumeXOAuthRequest(state) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(String(state || ''))) return null;
  const { data, error } = await table('yt_x_oauth_states')
    .delete()
    .eq('state_hash', hashState(state))
    .gt('expires_at', new Date().toISOString())
    .select('user_id,x_account_id,code_verifier')
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function exchangeXAuthorizationCode({ code, verifier }) {
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: config.xClientId,
    redirect_uri: config.xRedirectUri,
    code_verifier: verifier
  });
  return xTokenRequest(params);
}

export async function fetchXMe(accessToken) {
  const response = await fetch(`${X_API_BASE}/users/me?user.fields=id,name,username`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.data?.id) {
    throw new Error(`Could not read the X account profile (${response.status})`);
  }
  return data.data;
}

async function markXAccount(account, userId, status) {
  await table('yt_x_accounts').update({
    status,
    updated_at: new Date().toISOString()
  }).eq('id', account.id).eq('user_id', userId);
}

export async function ensureXAccessToken(account, userId, dispatcher) {
  const expiry = account.token_expiry ? new Date(account.token_expiry).getTime() : 0;
  if (account.encrypted_access_token && expiry > Date.now() + 60000) {
    return decryptSecret(account.encrypted_access_token);
  }
  if (!account.encrypted_refresh_token) {
    await markXAccount(account, userId, 'reauth_required');
    throw new Error('X account is not connected. Connect it from the X accounts tab.');
  }

  let tokens;
  try {
    tokens = await xTokenRequest(new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: decryptSecret(account.encrypted_refresh_token),
      client_id: config.xClientId
    }), dispatcher);
  } catch (error) {
    if (['invalid_grant', 'invalid_request'].includes(error.code) || /invalid_grant/i.test(error.message || '')) {
      await markXAccount(account, userId, 'reauth_required');
    }
    throw error;
  }

  const update = {
    encrypted_access_token: encryptSecret(tokens.access_token),
    token_expiry: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null,
    status: 'connected',
    updated_at: new Date().toISOString()
  };
  if (tokens.refresh_token) update.encrypted_refresh_token = encryptSecret(tokens.refresh_token);
  if (tokens.scope) update.scopes = tokens.scope.split(' ');
  const { error } = await table('yt_x_accounts').update(update)
    .eq('id', account.id).eq('user_id', userId);
  if (error) throw error;
  return tokens.access_token;
}

export async function createXDispatcher(proxy) {
  if (!proxy?.url) return { dispatcher: null, close: async () => {} };
  const dispatcher = new ProxyAgent(proxy.url);
  return {
    dispatcher,
    close: async () => {
      try { await dispatcher.close(); } catch { /* ignore */ }
    }
  };
}

async function prepareMedia(task) {
  if (!task.video_id) return { video: null, mediaPath: null, mediaDir: null };
  const { data: video, error } = await table('yt_videos').select('*')
    .eq('id', task.video_id).eq('user_id', task.user_id).maybeSingle();
  if (error) throw error;
  if (!video) throw new Error('Video attached to this task was not found');
  if (!video.file_path) throw new Error('The attached video has not been uploaded to storage yet');

  const object = await getObject(video.file_path);
  const mediaDir = await mkdtemp(join(tmpdir(), 'x-task-'));
  const fileName = String(video.file_name || 'media.mp4').replace(/[^a-zA-Z0-9._-]/g, '_');
  const mediaPath = join(mediaDir, fileName);
  await pipeline(object.Body, createWriteStream(mediaPath));
  return { video, mediaPath, mediaDir };
}

export async function uploadXMedia({ token, mediaPath, video, dispatcher }) {
  const info = await stat(mediaPath);
  const mediaType = video?.mime_type || 'video/mp4';
  const mediaCategory = mediaType === 'image/gif'
    ? 'tweet_gif'
    : mediaType.startsWith('image/') ? 'tweet_image' : 'tweet_video';

  const init = await xApiFetch('/media/upload/initialize', {
    method: 'POST',
    token,
    dispatcher,
    json: { media_type: mediaType, total_bytes: info.size, media_category: mediaCategory },
    timeoutMs: 60000
  });
  const mediaId = init?.data?.id;
  if (!mediaId) throw new Error('X media initialize did not return an id');

  const handle = await open(mediaPath, 'r');
  try {
    let segmentIndex = 0;
    for (let offset = 0; offset < info.size; offset += CHUNK_SIZE) {
      const length = Math.min(CHUNK_SIZE, info.size - offset);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      const form = new FormData();
      form.append('segment_index', String(segmentIndex));
      form.append('media', new Blob([buffer.subarray(0, bytesRead)], { type: mediaType }), video?.file_name || 'media.bin');
      await xApiFetch(`/media/upload/${encodeURIComponent(mediaId)}/append`, {
        method: 'POST',
        token,
        dispatcher,
        form,
        timeoutMs: 300000
      });
      segmentIndex += 1;
    }
  } finally {
    await handle.close();
  }

  await xApiFetch(`/media/upload/${encodeURIComponent(mediaId)}/finalize`, {
    method: 'POST',
    token,
    dispatcher,
    timeoutMs: 60000
  });
  await waitForMediaProcessing({ token, mediaId, dispatcher });
  return mediaId;
}

async function waitForMediaProcessing({ token, mediaId, dispatcher }) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const data = await xApiFetch(`/media/upload?command=STATUS&media_id=${encodeURIComponent(mediaId)}`, {
      token,
      dispatcher,
      timeoutMs: 60000
    });
    const info = data?.data?.processing_info || data?.processing_info;
    if (!info) return;
    if (info.state === 'succeeded') return;
    if (info.state === 'failed') {
      throw new Error(`X media processing failed: ${info.error?.message || 'unknown error'}`);
    }
    await sleep(Math.max(2, Number(info.check_after_secs) || 3) * 1000);
  }
  throw new Error('X media processing timed out');
}

export async function createXPost({ token, content, mediaId, dispatcher }) {
  const payload = {};
  if (content) payload.text = content;
  if (mediaId) payload.media = { media_ids: [String(mediaId)] };
  const data = await xApiFetch('/tweets', {
    method: 'POST',
    token,
    dispatcher,
    json: payload,
    timeoutMs: 60000
  });
  if (!data?.data?.id) throw new Error('X did not return a post id');
  return data.data;
}

export async function postXTask(task) {
  const { data: account, error } = await table('yt_x_accounts').select('*')
    .eq('id', task.x_account_id).eq('user_id', task.user_id).maybeSingle();
  if (error) throw error;
  if (!account) throw new Error('X account for this task was not found');
  return withAccountLock(`x-${account.id}`, () => postWithAccount(account, task));
}

const accountQueues = new Map();

function withAccountLock(key, taskFn) {
  const previous = accountQueues.get(key) || Promise.resolve();
  const run = previous.then(taskFn, taskFn);
  const guard = run.catch(() => {});
  accountQueues.set(key, guard);
  guard.finally(() => {
    if (accountQueues.get(key) === guard) accountQueues.delete(key);
  });
  return run;
}

async function postWithAccount(account, task) {
  const proxy = await proxyForId(account.proxy_id, task.user_id);
  const connection = await createXDispatcher(proxy);
  let media = { video: null, mediaPath: null, mediaDir: null };

  try {
    const token = await ensureXAccessToken(account, task.user_id, connection.dispatcher);
    let mediaId = null;
    if (task.video_id) {
      media = await prepareMedia(task);
      mediaId = await uploadXMedia({
        token,
        mediaPath: media.mediaPath,
        video: media.video,
        dispatcher: connection.dispatcher
      });
    }
    const posted = await createXPost({
      token,
      content: task.content,
      mediaId,
      dispatcher: connection.dispatcher
    });
    return { tweetId: posted.id, handle: account.handle };
  } finally {
    if (media.mediaDir) await rm(media.mediaDir, { recursive: true, force: true }).catch(() => {});
    await connection.close();
  }
}
