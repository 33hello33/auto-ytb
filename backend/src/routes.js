import express from 'express';
import { google } from 'googleapis';
import { table, requireUser } from './supabase.js';
import { config } from './config.js';
import { integrationStatus, settingsSnapshot, saveSettings } from './settings.js';
import { oauthClient, createOAuthState, consumeOAuthState, syncChannels, syncAccountChannel, encryptedTokens, youtubeClient } from './oauth.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { createUploadUrl } from './r2.js';
import { proxyForAccount, safeProxyRecord } from './proxy.js';

export const router = express.Router();

router.get('/api/health', (_req, res) => res.json({ ok: true }));

router.get('/api/auth/mode', (_req, res) => res.json({ localAuth: config.localAuth }));

router.get('/api/config/status', requireUser, (_req, res) => res.json(integrationStatus()));

router.get('/api/settings', requireUser, (_req, res) => res.json({
  status: integrationStatus(),
  settings: settingsSnapshot()
}));

router.put('/api/settings', requireUser, async (req, res) => {
  const admins = String(process.env.SETTINGS_ADMIN_EMAILS || '')
    .split(',')
    .map(email => email.trim().toLowerCase())
    .filter(Boolean);
  if (admins.length && !admins.includes(String(req.user.email || '').toLowerCase())) {
    return res.status(403).json({ error: 'Only emails listed in SETTINGS_ADMIN_EMAILS can change integration settings.' });
  }
  try {
    await saveSettings(req.body || {}, req.user.id);
    res.json({ status: integrationStatus(), settings: settingsSnapshot() });
  } catch (error) {
    const needsMigration = /yt_app_settings/.test(error.message);
    res.status(400).json({
      error: needsMigration
        ? `${error.message}. Apply supabase/migrations/009_youtube_manager_app_settings.sql in the Supabase SQL Editor first.`
        : error.message
    });
  }
});

router.get(['/api/oauth/google/start', '/api/youtube/oauth/start'], requireUser, async (req, res) => {
  if (!integrationStatus().googleOAuth) {
    return res.status(400).json({ error: 'Google OAuth is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI in backend/.env, then restart the backend.' });
  }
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
        'https://www.googleapis.com/auth/youtube.force-ssl',
        'https://www.googleapis.com/auth/yt-analytics.readonly'
      ]
    });
    res.json({ url });
  } catch (error) {
    const needsMigration = /yt_oauth_states|oauth_connection_id|schema cache/i.test(error.message || '');
    res.status(400).json({
      error: needsMigration
        ? `${error.message}. Apply supabase/migrations/007_youtube_manager_oauth_channels.sql and 008_youtube_manager_channel_proxies.sql in the Supabase SQL Editor.`
        : error.message || 'Could not start Google sign-in'
    });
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

async function refreshConnection(connection, userId, proxyUrl) {
  const refreshToken = decryptSecret(connection.encrypted_refresh_token);
  if (!refreshToken) {
    await setConnectionStatus(connection, userId, 'reauth_required');
    const error = new Error('Google authorization must be renewed');
    error.code = 'reauth_required';
    throw error;
  }
  const client = oauthClient(proxyUrl);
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
      const { data: accounts, error: accountError } = await table('yt_accounts').select('*')
        .eq('user_id', req.user.id)
        .eq('oauth_connection_id', connection.id);
      if (accountError) throw accountError;
      if (!accounts?.length) {
        results.push({ connectionId: connection.id, status: 'no_channels', channels: 0 });
        continue;
      }
      const resolved = [];
      for (const account of accounts) {
        try {
          resolved.push({ account, proxy: await proxyForAccount(account, req.user.id) });
        } catch (resolutionError) {
          resolved.push({ account, proxy: null, resolutionError });
        }
      }
      const tokenProxy = resolved.find(item => item.proxy)?.proxy.url;
      let accessToken;
      try {
        accessToken = await refreshConnection(connection, req.user.id, tokenProxy);
      } catch (error) {
        results.push({
          connectionId: connection.id,
          status: error.code === 'reauth_required' ? 'reauth_required' : 'error',
          channels: 0
        });
        continue;
      }
      const client = oauthClient();
      client.setCredentials({ access_token: accessToken });
      const statuses = [];
      for (const item of resolved) {
        const { account, proxy, resolutionError } = item;
        if (resolutionError) {
          statuses.push({ status: 'error', channels: 0 });
          if (account.proxy_id) {
            const { error: proxyError } = await table('yt_proxies').update({
              status: 'error',
              last_checked_at: new Date().toISOString()
            }).eq('id', account.proxy_id).eq('user_id', req.user.id);
            if (proxyError) throw proxyError;
          }
          continue;
        }
        try {
          await syncAccountChannel(account, client, proxy?.url);
          statuses.push({ status: 'connected', channels: 1 });
          if (proxy) {
            const { error: proxyError } = await table('yt_proxies').update({
              status: 'active',
              last_checked_at: new Date().toISOString()
            }).eq('id', proxy.id).eq('user_id', req.user.id);
            if (proxyError) throw proxyError;
          }
        } catch (error) {
          statuses.push({ status: error.code === 'reauth_required' ? 'reauth_required' : 'error', channels: 0 });
          if (proxy) {
            const { error: proxyError } = await table('yt_proxies').update({
              status: 'error',
              last_checked_at: new Date().toISOString()
            }).eq('id', proxy.id).eq('user_id', req.user.id);
            if (proxyError) throw proxyError;
          }
        }
      }
      results.push({
        connectionId: connection.id,
        status: statuses.some(item => item.status === 'reauth_required') ? 'reauth_required'
          : statuses.some(item => item.status === 'error') ? 'error'
          : 'connected',
        channels: statuses.filter(item => item.status === 'connected').length
      });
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
    const proxy = await proxyForAccount(account, req.user.id);
    const accessToken = await refreshConnection(connection, req.user.id, proxy?.url);
    const client = oauthClient();
    client.setCredentials({ access_token: accessToken });
    const accessible = await syncAccountChannel(account, client, proxy?.url);
    const status = accessible ? 'connected' : 'access_lost';
    if (proxy) {
      const { error: proxyError } = await table('yt_proxies').update({
        status: 'active',
        last_checked_at: new Date().toISOString()
      }).eq('id', proxy.id).eq('user_id', req.user.id);
      if (proxyError) throw proxyError;
    }
    res.json({ status, accessible, proxyStatus: proxy ? 'active' : null });
  } catch (error) {
    if (req.params.id && error.code !== 'reauth_required') {
      const { data: account, error: accountError } = await table('yt_accounts').select('proxy_id')
        .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
      if (accountError) return next(accountError);
      if (account?.proxy_id) {
        const { error: proxyError } = await table('yt_proxies').update({
          status: 'error',
          last_checked_at: new Date().toISOString()
        }).eq('id', account.proxy_id).eq('user_id', req.user.id);
        if (proxyError) return next(proxyError);
      }
    }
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

router.post('/api/youtube/accounts/:id/proxy', requireUser, async (req, res, next) => {
  try {
    const { data: account, error: accountError } = await table('yt_accounts').select('id')
      .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (accountError) throw accountError;
    if (!account) return res.status(404).json({ error: 'Account not found' });
    const proxyId = req.body?.proxyId || null;
    if (proxyId) {
      const { data: proxy, error: proxyError } = await table('yt_proxies').select('id')
        .eq('id', proxyId).eq('user_id', req.user.id).maybeSingle();
      if (proxyError) throw proxyError;
      if (!proxy) return res.status(404).json({ error: 'Proxy not found' });
      const { data: assigned, error: assignedError } = await table('yt_accounts').select('id')
        .eq('proxy_id', proxyId).neq('id', account.id).maybeSingle();
      if (assignedError) throw assignedError;
      if (assigned) return res.status(409).json({ error: 'This proxy is already assigned to another channel' });
    }
    const { data, error } = await table('yt_accounts').update({
      proxy_id: proxyId,
      updated_at: new Date().toISOString()
    }).eq('id', account.id).eq('user_id', req.user.id).select('id,proxy_id').single();
    if (error?.code === '23505') return res.status(409).json({ error: 'This proxy is already assigned to another channel' });
    if (error) throw error;
    res.json(data);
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
  if (!integrationStatus().storage) {
    return res.status(400).json({ error: 'Video storage is not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET_NAME in backend/.env, then restart the backend.' });
  }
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

const MIGRATION_010 = 'supabase/migrations/010_youtube_manager_video_metadata_comments.sql';

function withMigrationHint(error) {
  const message = error?.message || 'Request failed';
  if (/video_title|thumbnail_url|parent_comment_id|is_channel_owner|schema cache/i.test(message)) {
    return `${message}. Apply ${MIGRATION_010} in the Supabase SQL Editor first.`;
  }
  return message;
}

router.post('/api/accounts/:id/sync', requireUser, async (req, res) => {
  try {
    const { data: account, error: accountError } = await table('yt_accounts').select('*').eq('id', req.params.id).eq('user_id', req.user.id).single();
    if (accountError || !account) return res.status(404).json({ error: 'Account not found' });
    const connection = await connectionForAccount(account, req.user.id);
    if (!connection) return res.status(400).json({ error: 'OAuth connection not found' });
    const proxy = await proxyForAccount(account, req.user.id);
    const accessToken = await refreshConnection(connection, req.user.id, proxy?.url);
    const client = oauthClient();
    client.setCredentials({ access_token: accessToken });
    await syncAccountChannel(account, client, proxy?.url);

    const youtube = youtubeClient(client, proxy?.url);

    const channelInfo = await youtube.channels.list({ part: ['contentDetails'], id: [account.channel_id] });
    const uploadsPlaylistId = channelInfo.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;

    const videoIds = [];
    let pageToken;
    do {
      const page = await youtube.playlistItems.list({
        playlistId: uploadsPlaylistId,
        part: ['contentDetails'],
        maxResults: 50,
        pageToken
      });
      for (const item of page.data.items || []) {
        const videoId = item.contentDetails?.videoId;
        if (videoId) videoIds.push(videoId);
      }
      pageToken = page.data.nextPageToken || undefined;
    } while (pageToken && videoIds.length < 250);

    let syncedVideos = 0;
    let commentsWarning = '';
    for (let index = 0; index < videoIds.length; index += 50) {
      const batch = videoIds.slice(index, index + 50);
      const details = await youtube.videos.list({ id: batch, part: ['snippet', 'statistics'] });
      for (const video of details.data.items || []) {
        const stats = video.statistics || {};
        const snippet = video.snippet || {};
        const thumbnailUrl = snippet.thumbnails?.medium?.url
          || snippet.thumbnails?.high?.url
          || snippet.thumbnails?.default?.url
          || null;
        const { error: insertError } = await table('yt_video_stats').insert({
          account_id: account.id,
          youtube_video_id: video.id,
          video_title: snippet.title || null,
          thumbnail_url: thumbnailUrl,
          published_at: snippet.publishedAt || null,
          channel_id: snippet.channelId || account.channel_id,
          view_count: Number(stats.viewCount || 0),
          like_count: Number(stats.likeCount || 0),
          comment_count: Number(stats.commentCount || 0),
          recorded_at: new Date().toISOString()
        });
        if (insertError) throw insertError;
        syncedVideos += 1;
        try {
          const comments = await youtube.commentThreads.list({ videoId: video.id, part: ['snippet', 'replies'], maxResults: 100, order: 'time' });
          for (const thread of comments.data.items || []) {
            const top = thread.snippet?.topLevelComment;
            if (!top) continue;
            const { error: upsertError } = await table('yt_comments').upsert({
              account_id: account.id,
              youtube_video_id: video.id,
              comment_id: top.id,
              parent_comment_id: null,
              author_name: top.snippet?.authorDisplayName,
              author_channel_id: top.snippet?.authorChannelId?.value,
              comment_text: top.snippet?.textOriginal,
              published_at: top.snippet?.publishedAt,
              updated_at: top.snippet?.updatedAt || top.snippet?.publishedAt,
              like_count: Number(top.snippet?.likeCount || 0),
              is_channel_owner: Boolean(top.snippet?.authorChannelId?.value && top.snippet.authorChannelId.value === account.channel_id),
              moderation_status: top.snippet?.moderationStatus || 'published'
            }, { onConflict: 'account_id,comment_id' });
            if (upsertError) throw upsertError;
            for (const reply of thread.replies?.comments || []) {
              const { error: replyError } = await table('yt_comments').upsert({
                account_id: account.id,
                youtube_video_id: video.id,
                comment_id: reply.id,
                parent_comment_id: top.id,
                author_name: reply.snippet?.authorDisplayName,
                author_channel_id: reply.snippet?.authorChannelId?.value,
                comment_text: reply.snippet?.textOriginal,
                published_at: reply.snippet?.publishedAt,
                updated_at: reply.snippet?.updatedAt || reply.snippet?.publishedAt,
                like_count: Number(reply.snippet?.likeCount || 0),
                is_channel_owner: Boolean(reply.snippet?.authorChannelId?.value && reply.snippet.authorChannelId.value === account.channel_id),
                moderation_status: reply.snippet?.moderationStatus || 'published'
              }, { onConflict: 'account_id,comment_id' });
              if (replyError) throw replyError;
            }
          }
        } catch (commentError) {
          // Comments can be disabled per video; keep the statistics we already recorded.
          if (/video_title|thumbnail_url|parent_comment_id|is_channel_owner|schema cache/i.test(commentError.message || '')) {
            throw commentError;
          }
          if (/insufficientPermissions|insufficient permission/i.test(commentError.message || '')) {
            commentsWarning = 'Statistics were saved, but YouTube refused comment access. Reconnect the channel from Accounts to grant the comment-permission scope.';
          }
        }
      }
    }
    res.json({ synced: true, videos: syncedVideos, warning: commentsWarning || undefined });
  } catch (error) {
    res.status(400).json({ error: withMigrationHint(error) });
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
  const { data: accounts, error: accountsError } = await table('yt_accounts').select('id,channel_title').eq('user_id', req.user.id);
  if (accountsError) return res.status(400).json({ error: accountsError.message });
  const ids = (accounts || []).map(account => account.id);
  if (!ids.length) return res.json([]);
  const titleByAccount = Object.fromEntries((accounts || []).map(account => [account.id, account.channel_title]));
  const { data, error } = await table('yt_video_stats').select('*').in('account_id', ids).order('recorded_at', { ascending: false }).limit(2000);
  if (error) return res.status(400).json({ error: error.message });

  const latest = new Map();
  for (const row of data || []) {
    const key = `${row.account_id}:${row.youtube_video_id}`;
    const current = latest.get(key);
    if (!current || new Date(row.recorded_at) > new Date(current.recorded_at)) latest.set(key, row);
    else if (!current.video_title && row.video_title) latest.set(key, { ...current, video_title: row.video_title, thumbnail_url: current.thumbnail_url || row.thumbnail_url, published_at: current.published_at || row.published_at });
  }
  res.json([...latest.values()].map(row => ({ ...row, channel_title: titleByAccount[row.account_id] || null })));
});

async function videoContext(req, youtubeVideoId) {
  const { data: accounts, error: accountsError } = await table('yt_accounts').select('*').eq('user_id', req.user.id);
  if (accountsError) throw accountsError;
  const accountIds = (accounts || []).map(account => account.id);
  if (!accountIds.length) return null;
  const { data: stat, error: statError } = await table('yt_video_stats')
    .select('*')
    .eq('youtube_video_id', youtubeVideoId)
    .in('account_id', accountIds)
    .order('recorded_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (statError) throw statError;
  if (!stat) return null;
  const account = (accounts || []).find(item => item.id === stat.account_id);
  if (!account) return null;
  const connection = await connectionForAccount(account, req.user.id);
  if (!connection) throw new Error('OAuth connection not found');
  const proxy = await proxyForAccount(account, req.user.id);
  const accessToken = await refreshConnection(connection, req.user.id, proxy?.url);
  const client = oauthClient();
  client.setCredentials({ access_token: accessToken });
  return { account, youtube: youtubeClient(client, proxy?.url) };
}

router.get('/api/videos/:youtubeVideoId/comments', requireUser, async (req, res) => {
  try {
    const { data: accounts, error: accountsError } = await table('yt_accounts').select('id').eq('user_id', req.user.id);
    if (accountsError) throw accountsError;
    const ids = (accounts || []).map(account => account.id);
    if (!ids.length) return res.json([]);

    if (req.query.refresh === '1') {
      const context = await videoContext(req, req.params.youtubeVideoId);
      if (!context) return res.status(404).json({ error: 'Video not found for this account' });
      const threads = await context.youtube.commentThreads.list({
        videoId: req.params.youtubeVideoId,
        part: ['snippet', 'replies'],
        maxResults: 100,
        order: 'time'
      });
      for (const thread of threads.data.items || []) {
        const top = thread.snippet?.topLevelComment;
        if (!top) continue;
        const { error: topError } = await table('yt_comments').upsert({
          account_id: context.account.id,
          youtube_video_id: req.params.youtubeVideoId,
          comment_id: top.id,
          parent_comment_id: null,
          author_name: top.snippet?.authorDisplayName,
          author_channel_id: top.snippet?.authorChannelId?.value,
          comment_text: top.snippet?.textOriginal,
          published_at: top.snippet?.publishedAt,
          updated_at: top.snippet?.updatedAt || top.snippet?.publishedAt,
          like_count: Number(top.snippet?.likeCount || 0),
          is_channel_owner: Boolean(top.snippet?.authorChannelId?.value && top.snippet.authorChannelId.value === context.account.channel_id),
          moderation_status: top.snippet?.moderationStatus || 'published'
        }, { onConflict: 'account_id,comment_id' });
        if (topError) throw topError;
        for (const reply of thread.replies?.comments || []) {
          const { error: replyError } = await table('yt_comments').upsert({
            account_id: context.account.id,
            youtube_video_id: req.params.youtubeVideoId,
            comment_id: reply.id,
            parent_comment_id: top.id,
            author_name: reply.snippet?.authorDisplayName,
            author_channel_id: reply.snippet?.authorChannelId?.value,
            comment_text: reply.snippet?.textOriginal,
            published_at: reply.snippet?.publishedAt,
            updated_at: reply.snippet?.updatedAt || reply.snippet?.publishedAt,
            like_count: Number(reply.snippet?.likeCount || 0),
            is_channel_owner: Boolean(reply.snippet?.authorChannelId?.value && reply.snippet.authorChannelId.value === context.account.channel_id),
            moderation_status: reply.snippet?.moderationStatus || 'published'
          }, { onConflict: 'account_id,comment_id' });
          if (replyError) throw replyError;
        }
      }
    }

    const { data, error } = await table('yt_comments')
      .select('*')
      .eq('youtube_video_id', req.params.youtubeVideoId)
      .in('account_id', ids)
      .order('published_at', { ascending: false })
      .limit(200);
    if (error) throw error;
    res.json(data || []);
  } catch (error) {
    const denied = /insufficientPermissions|insufficient permission|forbidden/i.test(error.message || '');
    res.status(denied ? 403 : 400).json({
      error: denied
        ? 'YouTube denied access to comments. Reconnect the channel from Accounts so the new comment-permission scope is granted.'
        : withMigrationHint(error)
    });
  }
});

router.post('/api/comments/:commentId/reply', requireUser, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Reply text is required' });

    const { data: accounts, error: accountsError } = await table('yt_accounts').select('id').eq('user_id', req.user.id);
    if (accountsError) throw accountsError;
    const ids = (accounts || []).map(account => account.id);
    if (!ids.length) return res.status(400).json({ error: 'No YouTube channel is connected' });

    const { data: parent, error: parentError } = await table('yt_comments')
      .select('*')
      .eq('comment_id', req.params.commentId)
      .in('account_id', ids)
      .maybeSingle();
    if (parentError) throw parentError;
    if (!parent) return res.status(404).json({ error: 'Comment not found' });

    const context = await videoContext(req, parent.youtube_video_id);
    if (!context) return res.status(404).json({ error: 'Video not found for this account' });

    const inserted = await context.youtube.comments.insert({
      part: ['snippet'],
      requestBody: { snippet: { parentId: parent.comment_id, textOriginal: text } }
    });
    const created = inserted.data;
    const record = {
      account_id: parent.account_id,
      youtube_video_id: parent.youtube_video_id,
      comment_id: created.id,
      parent_comment_id: parent.comment_id,
      author_name: created.snippet?.authorDisplayName,
      author_channel_id: created.snippet?.authorChannelId?.value,
      comment_text: created.snippet?.textOriginal || text,
      published_at: created.snippet?.publishedAt,
      updated_at: created.snippet?.updatedAt || created.snippet?.publishedAt || new Date().toISOString(),
      like_count: Number(created.snippet?.likeCount || 0),
      is_channel_owner: true,
      moderation_status: created.snippet?.moderationStatus || 'published'
    };
    const { data: saved, error: saveError } = await table('yt_comments').upsert(record, { onConflict: 'account_id,comment_id' }).select('*').single();
    if (saveError) throw saveError;
    res.status(201).json(saved);
  } catch (error) {
    const denied = /insufficientPermissions|insufficient permission|forbidden/i.test(error.message || '');
    res.status(denied ? 403 : 400).json({
      error: denied
        ? 'YouTube denied the reply. Reconnect the channel from Accounts to grant the comment-permission scope, then try again.'
        : withMigrationHint(error)
    });
  }
});

router.post('/api/proxies', requireUser, async (req, res, next) => {
  try {
    const body = req.body || {};
    const type = String(body.proxyType || 'http').toLowerCase();
    const port = Number(body.port);
    if (!body.name?.trim() || !body.host?.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
      return res.status(400).json({ error: 'Name, host, and a valid port are required' });
    }
    if (!['http', 'https'].includes(type)) {
      return res.status(400).json({ error: 'Only HTTP and HTTPS proxies are supported' });
    }
    if (Boolean(body.username) !== Boolean(body.password)) {
      return res.status(400).json({ error: 'Proxy username and password must both be provided' });
    }
    const host = body.host.trim();
    if (!/^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])$/.test(host)) {
      return res.status(400).json({ error: 'Proxy host is invalid' });
    }
    try {
      const parsed = new URL(`${type}://${host}:${port}`);
      if (!parsed.hostname || parsed.port !== String(port)) throw new Error('Invalid proxy endpoint');
    } catch {
      return res.status(400).json({ error: 'Proxy host is invalid' });
    }
    const { data, error } = await table('yt_proxies').insert({
      user_id: req.user.id,
      name: body.name.trim(),
      proxy_type: type,
      host,
      port,
      username_encrypted: body.username ? encryptSecret(body.username) : null,
      password_encrypted: body.password ? encryptSecret(body.password) : null,
      country: body.country?.trim() || null,
      status: 'inactive'
    }).select('*').single();
    if (error) throw error;
    res.status(201).json(safeProxyRecord(data));
  } catch (error) {
    next(error);
  }
});

router.get('/api/proxies', requireUser, async (req, res, next) => {
  try {
    const { data, error } = await table('yt_proxies').select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json((data || []).map(safeProxyRecord));
  } catch (error) {
    next(error);
  }
});

router.delete('/api/proxies/:id', requireUser, async (req, res, next) => {
  try {
    const { data: assigned, error: assignmentError } = await table('yt_accounts').select('id')
      .eq('proxy_id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (assignmentError) throw assignmentError;
    if (assigned) return res.status(409).json({ error: 'Unassign this proxy from its channel before deleting it' });
    const { data, error } = await table('yt_proxies').delete()
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Proxy not found' });
    res.json({ deleted: true });
  } catch (error) {
    next(error);
  }
});
