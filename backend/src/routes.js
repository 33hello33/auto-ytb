import express from 'express';
import { google } from 'googleapis';
import { table, requireUser } from './supabase.js';
import { oauthClient, createOAuthState, consumeOAuthState, syncChannels, encryptedTokens } from './oauth.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { createUploadUrl } from './r2.js';

export const router = express.Router();

router.get('/api/health', (_req, res) => res.json({ ok: true }));

router.get(['/api/oauth/google/start', '/api/youtube/oauth/start'], requireUser, async (req, res, next) => {
  try {
    const client = oauthClient();
    const url = client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'select_account consent',
      state: await createOAuthState(req.user.id),
      scope: [
        'openid', 'email', 'profile',
        'https://www.googleapis.com/auth/youtube.upload',
        'https://www.googleapis.com/auth/youtube.readonly',
        'https://www.googleapis.com/auth/yt-analytics.readonly'
      ]
    });
    res.json({ url });
  } catch (error) {
    next(error);
  }
});

router.get(['/api/oauth/google/callback', '/api/youtube/oauth/callback'], async (req, res) => {
  try {
    const userId = await consumeOAuthState(String(req.query.state || ''));
    if (!userId) return res.status(400).json({ error: 'Invalid OAuth state' });
    if (req.query.error) return res.redirect(`${process.env.FRONTEND_URL || 'http://localhost:5173'}/accounts?oauth=denied`);
    const client = oauthClient();
    const { tokens } = await client.getToken(String(req.query.code || ''));
    client.setCredentials(tokens);
    const oauth2 = google.oauth2({ version: 'v2', auth: client });
    const identity = await oauth2.userinfo.get();
    const { data: previousConnection, error: previousError } = await table('yt_oauth_connections')
      .select('encrypted_refresh_token')
      .eq('user_id', userId)
      .eq('google_subject', identity.data.id)
      .maybeSingle();
    if (previousError) throw previousError;
    if (!tokens.refresh_token && !previousConnection?.encrypted_refresh_token) {
      throw new Error('Google did not issue offline access');
    }
    const storedTokens = encryptedTokens(tokens, previousConnection?.encrypted_refresh_token);
    const { data: connection, error } = await table('yt_oauth_connections').upsert({
      user_id: userId,
      google_subject: identity.data.id,
      encrypted_access_token: storedTokens.access,
      encrypted_refresh_token: storedTokens.refresh,
      token_expiry: storedTokens.expiry,
      scopes: storedTokens.scopes,
      status: 'connected',
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id,google_subject' }).select('id').single();
    if (error) throw error;
    const channels = await syncChannels(userId, client, connection.id);
    if (!channels.length) {
      const { data: linkedAccounts, error: accountError } = await table('yt_accounts')
        .select('id')
        .eq('user_id', userId)
        .eq('oauth_connection_id', connection.id);
      if (accountError) throw accountError;
      if (!linkedAccounts?.length) {
        const token = tokens.refresh_token
          || decryptSecret(previousConnection?.encrypted_refresh_token)
          || tokens.access_token;
        const revokeResponse = await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token })
        });
        if (!revokeResponse.ok) throw new Error('Could not revoke authorization without an accessible channel');
        const { error: deleteError } = await table('yt_oauth_connections').delete()
          .eq('id', connection.id)
          .eq('user_id', userId);
        if (deleteError) throw deleteError;
      }
    }
    const status = channels.length ? 'connected' : 'no_channels';
    const frontend = new URL('/accounts', process.env.FRONTEND_URL || 'http://localhost:5173');
    frontend.searchParams.set('oauth', status);
    if (channels.length) frontend.searchParams.set('connection', connection.id);
    res.redirect(frontend.toString());
  } catch {
    const frontend = new URL('/accounts', process.env.FRONTEND_URL || 'http://localhost:5173');
    frontend.searchParams.set('oauth', 'failed');
    res.redirect(frontend.toString());
  }
});

router.get(['/api/accounts', '/api/youtube/accounts'], requireUser, async (req, res) => {
  const { data, error } = await table('yt_accounts').select('*').eq('user_id', req.user.id).order('channel_title');
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

async function setConnectionStatus(connection, userId, status) {
  const { error: connectionError } = await table('yt_oauth_connections')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('id', connection.id)
    .eq('user_id', userId);
  if (connectionError) throw connectionError;
  const { error: accountError } = await table('yt_accounts')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('oauth_connection_id', connection.id)
    .eq('user_id', userId);
  if (accountError) throw accountError;
}

async function refreshConnection(connection, userId) {
  const refreshToken = decryptSecret(connection.encrypted_refresh_token);
  if (!refreshToken) {
    await setConnectionStatus(connection, userId, 'reauth_required');
    const error = new Error('Google authorization must be renewed');
    error.code = 'reauth_required';
    throw error;
  }
  const client = oauthClient();
  client.setCredentials({ refresh_token: refreshToken });
  let credentials;
  try {
    ({ credentials } = await client.refreshAccessToken());
  } catch (error) {
    if (error.response?.data?.error === 'invalid_grant') {
      await setConnectionStatus(connection, userId, 'reauth_required');
      const reauthError = new Error('Google authorization expired or was revoked');
      reauthError.code = 'reauth_required';
      throw reauthError;
    }
    throw error;
  }
  if (!credentials.access_token) throw new Error('Could not refresh Google authorization');
  const update = {
    encrypted_access_token: encryptSecret(credentials.access_token),
    token_expiry: credentials.expiry_date ? new Date(credentials.expiry_date).toISOString() : null,
    status: 'connected',
    updated_at: new Date().toISOString()
  };
  if (credentials.refresh_token) {
    update.encrypted_refresh_token = encryptSecret(credentials.refresh_token);
  }
  const { error } = await table('yt_oauth_connections').update(update)
    .eq('id', connection.id)
    .eq('user_id', userId);
  if (error) throw error;
  return credentials.access_token;
}

async function connectionForAccount(account, userId) {
  if (account.oauth_connection_id) {
    const { data, error } = await table('yt_oauth_connections').select('*')
      .eq('id', account.oauth_connection_id)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }
  const { data, error } = await table('yt_oauth_connections').select('*')
    .eq('user_id', userId);
  if (error) throw error;
  if (data?.length === 1) return data[0];
  if (data?.length > 1) throw new Error('This channel is not linked to an OAuth connection; reconnect it');
  return null;
}

router.post('/api/youtube/accounts/refresh', requireUser, async (req, res, next) => {
  try {
    const { data: connections, error } = await table('yt_oauth_connections')
      .select('*')
      .eq('user_id', req.user.id);
    if (error) throw error;
    const results = [];
    for (const connection of connections || []) {
      try {
        const accessToken = await refreshConnection(connection, req.user.id);
        const client = oauthClient();
        client.setCredentials({ access_token: accessToken });
        const channels = await syncChannels(req.user.id, client, connection.id);
        results.push({ connectionId: connection.id, status: 'connected', channels: channels.length });
      } catch (error) {
        results.push({
          connectionId: connection.id,
          status: error.code === 'reauth_required' ? 'reauth_required' : 'error'
        });
      }
    }
    res.json({ results });
  } catch (error) {
    next(error);
  }
});

router.get('/api/youtube/accounts/:id/status', requireUser, async (req, res, next) => {
  try {
    const { data: account, error } = await table('yt_accounts').select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!account) return res.status(404).json({ error: 'Account not found' });
    const connection = await connectionForAccount(account, req.user.id);
    if (!connection) {
      const { error: updateError } = await table('yt_accounts')
        .update({ status: 'reauth_required', updated_at: new Date().toISOString() })
        .eq('id', account.id).eq('user_id', req.user.id);
      if (updateError) throw updateError;
      return res.json({ status: 'reauth_required', accessible: false });
    }
    const accessToken = await refreshConnection(connection, req.user.id);
    const client = oauthClient();
    client.setCredentials({ access_token: accessToken });
    const channels = await syncChannels(req.user.id, client, connection.id);
    const accessible = channels.some(channel => channel.id === account.channel_id);
    const status = accessible ? 'connected' : 'access_lost';
    const { error: updateError } = await table('yt_accounts').update({
      status,
      last_sync_at: accessible ? new Date().toISOString() : account.last_sync_at,
      updated_at: new Date().toISOString()
    }).eq('id', account.id).eq('user_id', req.user.id);
    if (updateError) throw updateError;
    res.json({ status, accessible });
  } catch (error) {
    if (error.code === 'reauth_required') {
      return res.status(401).json({ status: 'reauth_required', accessible: false, error: error.message });
    }
    next(error);
  }
});

router.delete('/api/youtube/accounts/:id', requireUser, async (req, res, next) => {
  try {
    const { data: account, error } = await table('yt_accounts').select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!account) return res.status(404).json({ error: 'Account not found' });
    const connection = await connectionForAccount(account, req.user.id);
    if (connection) {
      const { data: others, error: othersError } = await table('yt_accounts').select('id')
        .eq('oauth_connection_id', connection.id)
        .eq('user_id', req.user.id)
        .neq('id', account.id);
      if (othersError) throw othersError;
      if (!others?.length) {
        const token = decryptSecret(connection.encrypted_refresh_token)
          || decryptSecret(connection.encrypted_access_token);
        if (!token) {
          return res.status(409).json({ error: 'No Google token is available to revoke; renew authorization before removing the final channel' });
        }
        const response = await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token })
        });
        if (!response.ok) {
          return res.status(502).json({ error: 'Google could not revoke this connection; the channel was not removed' });
        }
        const { error: accountError } = await table('yt_accounts').delete()
          .eq('id', account.id).eq('user_id', req.user.id);
        if (accountError) throw accountError;
        const { error: connectionError } = await table('yt_oauth_connections').delete()
          .eq('id', connection.id).eq('user_id', req.user.id);
        if (connectionError) throw connectionError;
        return res.json({ deleted: true, revoked: true });
      }
    }
    const { error: deleteError } = await table('yt_accounts').delete()
      .eq('id', account.id).eq('user_id', req.user.id);
    if (deleteError) throw deleteError;
    res.json({ deleted: true });
  } catch (error) {
    next(error);
  }
});

router.get('/api/videos', requireUser, async (req, res) => {
  const { data, error } = await table('yt_videos').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

router.post('/api/videos', requireUser, async (req, res) => {
  const body = req.body || {};
  const { data, error } = await table('yt_videos').insert({
    user_id: req.user.id,
    title: body.title,
    description: body.description || '',
    file_name: body.fileName,
    file_size: body.fileSize,
    mime_type: body.mimeType,
    tags: Array.isArray(body.tags) ? body.tags : [],
    category_id: body.categoryId || '22'
  }).select('*').single();
  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json(data);
});

router.post('/api/videos/:id/upload-url', requireUser, async (req, res) => {
  const { data: video, error } = await table('yt_videos').select('*').eq('id', req.params.id).eq('user_id', req.user.id).single();
  if (error || !video) return res.status(404).json({ error: 'Video not found' });
  const key = `videos/${req.user.id}/${video.id}/${video.file_name || 'video.mp4'}`;
  const url = await createUploadUrl(key, video.mime_type);
  await table('yt_videos').update({ file_path: key }).eq('id', video.id).eq('user_id', req.user.id);
  res.json({ url, key });
});

router.post('/api/tasks', requireUser, async (req, res) => {
  const body = req.body || {};
  const [account, video] = await Promise.all([
    table('yt_accounts').select('id').eq('id', body.accountId).eq('user_id', req.user.id).maybeSingle(),
    table('yt_videos').select('id').eq('id', body.videoId).eq('user_id', req.user.id).maybeSingle()
  ]);
  if (account.error || !account.data || video.error || !video.data) return res.status(400).json({ error: 'Account or video is not owned by this user' });
  const { data, error } = await table('yt_upload_tasks').insert({
    user_id: req.user.id,
    account_id: body.accountId,
    video_id: body.videoId,
    title: body.title,
    description: body.description || '',
    tags: Array.isArray(body.tags) ? body.tags : [],
    category_id: body.categoryId || '22',
    privacy_status: body.privacyStatus || 'private',
    scheduled_at: body.scheduledAt || null,
    status: 'pending'
  }).select('*').single();
  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json(data);
});

router.get('/api/tasks', requireUser, async (req, res) => {
  const { data, error } = await table('yt_upload_tasks').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

router.post('/api/tasks/:id/cancel', requireUser, async (req, res) => {
  const { data, error } = await table('yt_upload_tasks').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', req.params.id).eq('user_id', req.user.id).eq('status', 'pending').select('*').single();
  if (error) return res.status(404).json({ error: 'Pending task not found' });
  res.json(data);
});

router.post('/api/accounts/:id/sync', requireUser, async (req, res) => {
  try {
    const { data: account, error: accountError } = await table('yt_accounts').select('*').eq('id', req.params.id).eq('user_id', req.user.id).single();
    if (accountError || !account) return res.status(404).json({ error: 'Account not found' });
    const connection = await connectionForAccount(account, req.user.id);
    if (!connection) return res.status(400).json({ error: 'OAuth connection not found' });
    const accessToken = await refreshConnection(connection, req.user.id);
    const client = oauthClient();
    client.setCredentials({ access_token: accessToken });
    await syncChannels(req.user.id, client, connection.id);

    const youtube = google.youtube({ version: 'v3', auth: client });
    const channelVideos = await youtube.search.list({ forMine: true, type: ['video'], maxResults: 50, part: ['snippet'] });
    for (const item of channelVideos.data.items || []) {
      const videoId = item.id?.videoId;
      if (!videoId) continue;
      const details = await youtube.videos.list({ id: [videoId], part: ['statistics','snippet'] });
      const stats = details.data.items?.[0]?.statistics || {};
      await table('yt_video_stats').insert({
        account_id: account.id,
        youtube_video_id: videoId,
        view_count: Number(stats.viewCount || 0),
        like_count: Number(stats.likeCount || 0),
        comment_count: Number(stats.commentCount || 0),
        recorded_at: new Date().toISOString()
      });
      const comments = await youtube.commentThreads.list({ videoId, part: ['snippet'], maxResults: 100 });
      for (const thread of comments.data.items || []) {
        const top = thread.snippet?.topLevelComment;
        if (!top) continue;
        await table('yt_comments').upsert({
          account_id: account.id,
          youtube_video_id: videoId,
          comment_id: top.id,
          author_name: top.snippet?.authorDisplayName,
          author_channel_id: top.snippet?.authorChannelId?.value,
          comment_text: top.snippet?.textOriginal,
          published_at: top.snippet?.publishedAt,
          updated_at: top.snippet?.updatedAt || top.snippet?.publishedAt,
          like_count: Number(top.snippet?.likeCount || 0),
          moderation_status: top.snippet?.moderationStatus || 'published'
        }, { onConflict: 'account_id,comment_id' });
      }
    }
    res.json({ synced: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/api/comments', requireUser, async (req, res) => {
  const { data: accounts, error: accountsError } = await table('yt_accounts').select('id').eq('user_id', req.user.id);
  if (accountsError) return res.status(400).json({ error: accountsError.message });
  const ids = (accounts || []).map(account => account.id);
  if (!ids.length) return res.json([]);
  const { data, error } = await table('yt_comments').select('*').in('account_id', ids).order('published_at', { ascending: false }).limit(500);
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

router.get('/api/stats', requireUser, async (req, res) => {
  const { data: accounts, error: accountsError } = await table('yt_accounts').select('id').eq('user_id', req.user.id);
  if (accountsError) return res.status(400).json({ error: accountsError.message });
  const ids = (accounts || []).map(account => account.id);
  if (!ids.length) return res.json([]);
  const { data, error } = await table('yt_video_stats').select('*').in('account_id', ids).order('recorded_at', { ascending: false }).limit(500);
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

router.post('/api/proxies', requireUser, async (req, res) => {
  const body = req.body || {};
  const { data, error } = await table('yt_proxies').insert({
    user_id: req.user.id,
    name: body.name,
    proxy_type: body.proxyType || 'http',
    host: body.host,
    port: Number(body.port),
    username_encrypted: body.username ? encryptSecret(body.username) : null,
    password_encrypted: body.password ? encryptSecret(body.password) : null,
    country: body.country,
    status: body.status || 'inactive'
  }).select('*').single();
  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json(data);
});

router.get('/api/proxies', requireUser, async (req, res) => {
  const { data, error } = await table('yt_proxies').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json((data || []).map(({ username_encrypted, password_encrypted, ...proxy }) => proxy));
});
