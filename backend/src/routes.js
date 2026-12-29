import express from 'express';
import { randomBytes } from 'node:crypto';
import { google } from 'googleapis';
import { table, requireUser } from './supabase.js';
import { config } from './config.js';
import { integrationStatus, settingsSnapshot, saveSettings } from './settings.js';
import { oauthClient, createOAuthState, consumeOAuthState, syncChannels, syncAccountChannel, encryptedTokens, youtubeClient, resolveGoogleCredentials, refreshConnection } from './oauth.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { createUploadUrl, deleteObject } from './r2.js';
import { proxyForAccount, proxyForId, safeProxyRecord } from './proxy.js';
import { normalizeProxyType } from './proxyUrl.js';
import {
  browserStatus,
  getBrowserSession,
  listBrowserSessions,
  openPlainBrowser,
  startBrowserSession,
  stopBrowserSession
} from './browser.js';
import { createXOAuthRequest, consumeXOAuthRequest, exchangeXAuthorizationCode, fetchXMe } from './xApi.js';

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

function publicGoogleClient(client) {
  return {
    id: client.id,
    name: client.name,
    client_id: client.client_id,
    redirect_uri: client.redirect_uri,
    created_at: client.created_at,
    updated_at: client.updated_at
  };
}

function googleClientErrorHint(error) {
  const message = error?.message || 'Request failed';
  if (/yt_oauth_clients|google_client_id|oauth_client_id/.test(message)) {
    return `${message}. Apply supabase/migrations/014_youtube_manager_oauth_clients.sql in the Supabase SQL Editor first.`;
  }
  return message;
}

router.get('/api/oauth/google/clients', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_oauth_clients').select('*')
      .eq('user_id', req.user.id)
      .order('created_at');
    if (error) throw error;
    res.json((data || []).map(publicGoogleClient));
  } catch (error) {
    res.status(400).json({ error: googleClientErrorHint(error) });
  }
});

router.post('/api/oauth/google/clients', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.name?.trim() || !body.clientId?.trim() || !body.clientSecret?.trim()) {
      return res.status(400).json({ error: 'Name, client ID, and client secret are required' });
    }
    const redirectUri = body.redirectUri?.trim() || config.googleRedirectUri;
    if (!/^https?:\/\/\S+$/i.test(redirectUri || '')) {
      return res.status(400).json({ error: 'Redirect URI must be an http(s) URL' });
    }
    const { data, error } = await table('yt_oauth_clients').insert({
      user_id: req.user.id,
      name: body.name.trim(),
      client_id: body.clientId.trim(),
      client_secret_encrypted: encryptSecret(body.clientSecret.trim()),
      redirect_uri: redirectUri
    }).select('*').single();
    if (error?.code === '23505') return res.status(409).json({ error: 'This Google client ID is already added' });
    if (error) throw error;
    res.status(201).json(publicGoogleClient(data));
  } catch (error) {
    res.status(400).json({ error: googleClientErrorHint(error) });
  }
});

router.delete('/api/oauth/google/clients/:id', requireUser, async (req, res) => {
  try {
    const { data: used, error: usedError } = await table('yt_oauth_connections').select('id')
      .eq('oauth_client_id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (usedError) throw usedError;
    if (used) {
      return res.status(409).json({ error: 'This client is used by a connected Google account. Reconnect or remove those accounts before deleting it.' });
    }
    const { data, error } = await table('yt_oauth_clients').delete()
      .eq('id', req.params.id).eq('user_id', req.user.id).select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Google OAuth client not found' });
    res.json({ deleted: true });
  } catch (error) {
    res.status(400).json({ error: googleClientErrorHint(error) });
  }
});

async function createGoogleAuthUrl(userId, clientRowId) {
  const credentials = await resolveGoogleCredentials({ userId, clientRowId });
  if (!credentials.clientId || !credentials.clientSecret) {
    throw new Error('Google OAuth is not configured. Add a Google OAuth client in Settings or set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI in backend/.env.');
  }
  const client = oauthClient(null, credentials);
  const url = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'select_account consent',
    state: await createOAuthState(userId, credentials.id || null),
    scope: [
      'openid', 'email', 'profile',
      'https://www.googleapis.com/auth/youtube.upload',
      'https://www.googleapis.com/auth/youtube.readonly',
      'https://www.googleapis.com/auth/youtube.force-ssl',
      'https://www.googleapis.com/auth/yt-analytics.readonly'
    ]
  });
  return { url, clientName: credentials.name || 'Default Google OAuth' };
}

function googleAuthError(error) {
  const message = error?.message || 'Could not start Google sign-in';
  const needsMigration = /yt_oauth_clients|google_client_id|yt_oauth_states|oauth_connection_id|schema cache/i.test(message);
  return needsMigration
    ? `${message}. Apply supabase/migrations/014_youtube_manager_oauth_clients.sql (and earlier OAuth migrations) in the Supabase SQL Editor.`
    : message;
}

router.get(['/api/oauth/google/start', '/api/youtube/oauth/start'], requireUser, async (req, res) => {
  try {
    const clientRowId = req.query.clientId ? String(req.query.clientId) : null;
    res.json(await createGoogleAuthUrl(req.user.id, clientRowId));
  } catch (error) {
    res.status(400).json({ error: googleAuthError(error) });
  }
});

router.post('/api/youtube/oauth/chromium', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    const clientRowId = body.clientId ? String(body.clientId) : null;
    let profileKey = String(body.profileKey || '').trim();
    let proxyId = body.proxyId || null;
    if (body.profileId) {
      const { data: profileRow, error: profileError } = await table('yt_browser_profiles').select('*')
        .eq('id', body.profileId).eq('user_id', req.user.id).maybeSingle();
      if (profileError) throw profileError;
      if (!profileRow) return res.status(404).json({ error: 'Chromium profile not found' });
      profileKey = profileRow.profile_key;
      proxyId = profileRow.proxy_id || null;
    }
    if (!profileKey) return res.status(400).json({ error: 'profileKey or profileId is required' });
    const { url, clientName } = await createGoogleAuthUrl(req.user.id, clientRowId);
    const proxy = proxyId ? await proxyForId(proxyId, req.user.id) : null;
    const reused = listBrowserSessions(req.user.id).some(session => session.profileKey === profileKey);
    const session = await startBrowserSession({
      userId: req.user.id,
      profileKey,
      kind: 'google',
      startUrl: url,
      proxy
    });
    if (reused) {
      const internal = getBrowserSession(session.id);
      await internal?.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    }
    res.status(201).json({ url, clientName, session, reused });
  } catch (error) {
    res.status(400).json({ error: socialErrorHint({ message: googleAuthError(error) }) });
  }
});

router.post('/api/youtube/oauth/chrome', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    const clientRowId = body.clientId ? String(body.clientId) : null;
    let profileKey = String(body.profileKey || '').trim();
    let proxyId = body.proxyId || null;
    if (body.profileId) {
      const { data: profileRow, error: profileError } = await table('yt_browser_profiles').select('*')
        .eq('id', body.profileId).eq('user_id', req.user.id).maybeSingle();
      if (profileError) throw profileError;
      if (!profileRow) return res.status(404).json({ error: 'Profile not found' });
      profileKey = profileRow.profile_key;
      proxyId = profileRow.proxy_id || null;
    } else if (!profileKey && body.accountId) {
      const { data: account, error: accountError } = await table('yt_accounts').select('*')
        .eq('id', body.accountId).eq('user_id', req.user.id).maybeSingle();
      if (accountError) throw accountError;
      if (!account) return res.status(404).json({ error: 'Account not found' });
      profileKey = youtubeProfileKey(account);
      proxyId = account.proxy_id || null;
    }
    if (!profileKey) return res.status(400).json({ error: 'profileKey, profileId, or accountId is required' });
    const { url, clientName } = await createGoogleAuthUrl(req.user.id, clientRowId);
    const proxy = proxyId ? await proxyForId(proxyId, req.user.id) : null;
    const result = await openPlainBrowser({
      userId: req.user.id,
      profileKey,
      startUrl: url,
      proxy
    });
    res.status(201).json({ url, clientName, ...result });
  } catch (error) {
    res.status(400).json({ error: socialErrorHint({ message: googleAuthError(error) }) });
  }
});

router.get(['/api/oauth/google/callback', '/api/youtube/oauth/callback'], async (req, res) => {
  const frontend = new URL('/accounts', config.frontendUrl);
  try {
    const stateRow = await consumeOAuthState(String(req.query.state || ''));
    if (!stateRow) {
      frontend.searchParams.set('oauth', 'failed');
      return res.redirect(frontend.toString());
    }
    const { userId, googleClientId } = stateRow;
    if (req.query.error) {
      frontend.searchParams.set('oauth', 'denied');
      return res.redirect(frontend.toString());
    }
    const credentials = await resolveGoogleCredentials({ userId, clientRowId: googleClientId });
    const client = oauthClient(null, credentials);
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
    const connectionPayload = {
      user_id: userId,
      google_subject: identity.data.id,
      encrypted_access_token: storedTokens.access,
      encrypted_refresh_token: storedTokens.refresh,
      token_expiry: storedTokens.expiry,
      scopes: storedTokens.scopes,
      status: 'connected',
      updated_at: new Date().toISOString()
    };
    if (googleClientId) connectionPayload.oauth_client_id = googleClientId;
    const { data: connection, error } = await table('yt_oauth_connections').upsert(connectionPayload, { onConflict: 'user_id,google_subject' }).select('id').single();
    if (error) throw error;
    const channels = await syncChannels(userId, client, connection.id);
    if (identity.data.email) {
      const { error: emailError } = await table('yt_accounts')
        .update({ email: identity.data.email })
        .eq('user_id', userId)
        .eq('oauth_connection_id', connection.id)
        .is('email', null);
      // Migration 015 may not be applied yet; keep the OAuth result in that case.
      if (emailError && !/email/i.test(emailError.message)) throw emailError;
    }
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
    frontend.searchParams.set('oauth', status);
    if (channels.length) frontend.searchParams.set('connection', connection.id);
    res.redirect(frontend.toString());
  } catch {
    frontend.searchParams.set('oauth', 'failed');
    res.redirect(frontend.toString());
  }
});

router.get(['/api/accounts', '/api/youtube/accounts'], requireUser, async (req, res) => {
  const { data, error } = await table('yt_accounts').select('*').eq('user_id', req.user.id).order('channel_title');
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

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
      const credentials = await resolveGoogleCredentials({ userId: req.user.id, clientRowId: connection.oauth_client_id });
      const client = oauthClient(null, credentials);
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
      const { data: proxy, error: proxyError } = await table('yt_proxies').select('id,proxy_type')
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

router.delete('/api/videos/:id', requireUser, async (req, res, next) => {
  try {
    const { data: video, error } = await table('yt_videos').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (error) throw error;
    if (!video) return res.status(404).json({ error: 'Video not found' });
    const storageDeleted = Boolean(video.file_path) && integrationStatus().storage;
    if (storageDeleted) {
      await deleteObject(video.file_path);
    }
    const { error: deleteError } = await table('yt_videos').delete().eq('id', video.id).eq('user_id', req.user.id);
    if (deleteError) throw deleteError;
    res.json({ deleted: true, storageDeleted });
  } catch (error) {
    next(error);
  }
});

router.post('/api/tasks', requireUser, async (req, res) => {
  const body = req.body || {};
  const [account, video] = await Promise.all([
    table('yt_accounts').select('id').eq('id', body.accountId).eq('user_id', req.user.id).maybeSingle(),
    table('yt_videos').select('id').eq('id', body.videoId).eq('user_id', req.user.id).maybeSingle()
  ]);
  if (account.error || !account.data || video.error || !video.data) return res.status(400).json({ error: 'Account or video is not owned by this user' });
  let scheduledAt = null;
  if (body.scheduledAt) {
    const parsed = new Date(body.scheduledAt);
    if (Number.isNaN(parsed.getTime())) return res.status(400).json({ error: 'Scheduled time is invalid' });
    scheduledAt = parsed.toISOString();
  }
  const { data, error } = await table('yt_upload_tasks').insert({
    user_id: req.user.id,
    account_id: body.accountId,
    video_id: body.videoId,
    title: body.title,
    description: body.description || '',
    tags: Array.isArray(body.tags) ? body.tags : [],
    category_id: body.categoryId || '22',
    privacy_status: body.privacyStatus || 'public',
    scheduled_at: scheduledAt,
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

router.post('/api/tasks/:id/retry', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_upload_tasks')
      .update({
        status: 'pending',
        retry_count: 0,
        last_error: null,
        updated_at: new Date().toISOString()
      })
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .eq('status', 'failed')
      .select('*')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Failed task not found' });
    res.json(data);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.patch('/api/tasks/:id', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    const { data: task, error } = await table('yt_upload_tasks').select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!['pending', 'failed'].includes(task.status)) {
      return res.status(409).json({ error: 'Only pending or failed tasks can be edited' });
    }

    const update = {};
    if (body.accountId !== undefined) {
      const { data: account, error: accountError } = await table('yt_accounts').select('id')
        .eq('id', body.accountId)
        .eq('user_id', req.user.id)
        .maybeSingle();
      if (accountError) throw accountError;
      if (!account) return res.status(400).json({ error: 'Account is not owned by this user' });
      update.account_id = body.accountId;
    }
    if (body.videoId !== undefined) {
      const { data: video, error: videoError } = await table('yt_videos').select('id')
        .eq('id', body.videoId)
        .eq('user_id', req.user.id)
        .maybeSingle();
      if (videoError) throw videoError;
      if (!video) return res.status(400).json({ error: 'Video is not owned by this user' });
      update.video_id = body.videoId;
    }
    if (body.title !== undefined) {
      const title = String(body.title).trim();
      if (!title) return res.status(400).json({ error: 'YouTube title is required' });
      update.title = title;
    }
    if (body.description !== undefined) update.description = String(body.description ?? '');
    if (body.tags !== undefined) update.tags = Array.isArray(body.tags) ? body.tags : [];
    if (body.categoryId !== undefined) update.category_id = body.categoryId || '22';
    if (body.privacyStatus !== undefined) update.privacy_status = body.privacyStatus || 'public';
    if (body.scheduledAt !== undefined) {
      if (body.scheduledAt) {
        const parsed = new Date(body.scheduledAt);
        if (Number.isNaN(parsed.getTime())) {
          return res.status(400).json({ error: 'Scheduled time is invalid' });
        }
        update.scheduled_at = parsed.toISOString();
      } else {
        update.scheduled_at = null;
      }
    }
    if (!Object.keys(update).length) {
      return res.status(400).json({ error: 'No task changes were provided' });
    }

    update.updated_at = new Date().toISOString();
    const { data: updated, error: updateError } = await table('yt_upload_tasks').update(update)
      .eq('id', task.id)
      .eq('user_id', req.user.id)
      .select('*')
      .single();
    if (updateError) throw updateError;
    res.json(updated);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

const MIGRATION_010 = 'supabase/migrations/010_youtube_manager_video_metadata_comments.sql';

function withMigrationHint(error) {
  const message = error?.message || 'Request failed';
  if (/video_title|thumbnail_url|parent_comment_id|is_channel_owner|schema cache/i.test(message)) {
    return `${message}. Apply ${MIGRATION_010} in the Supabase SQL Editor first.`;
  }
  return message;
}

const COMMENT_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

async function syncAccountStats(account, userId) {
    const connection = await connectionForAccount(account, userId);
    if (!connection) throw new Error('OAuth connection not found');
    const proxy = await proxyForAccount(account, userId);
    const accessToken = await refreshConnection(connection, userId, proxy?.url);
    const client = oauthClient();
    client.setCredentials({ access_token: accessToken });
    await syncAccountChannel(account, client, proxy?.url);

    const youtube = youtubeClient(client, proxy?.url);
    const canReadComments = Array.isArray(connection.scopes) && connection.scopes.includes(COMMENT_SCOPE);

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
    let commentsWarning = canReadComments
      ? ''
      : 'Statistics were saved, but YouTube refused comment access. Reconnect the channel from Accounts to grant the comment-permission scope.';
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
        if (canReadComments) try {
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
    return { videos: syncedVideos, warning: commentsWarning || undefined };
}

router.post('/api/accounts/:id/sync', requireUser, async (req, res) => {
  try {
    const { data: account, error: accountError } = await table('yt_accounts').select('*').eq('id', req.params.id).eq('user_id', req.user.id).single();
    if (accountError || !account) return res.status(404).json({ error: 'Account not found' });
    const result = await syncAccountStats(account, req.user.id);
    res.json({ synced: true, videos: result.videos, warning: result.warning });
  } catch (error) {
    res.status(400).json({ error: withMigrationHint(error) });
  }
});

router.post('/api/accounts/sync-all', requireUser, async (req, res) => {
  try {
    const { data: accounts, error } = await table('yt_accounts').select('*')
      .eq('user_id', req.user.id)
      .order('channel_title');
    if (error) throw error;
    const results = [];
    for (const account of accounts || []) {
      try {
        const result = await syncAccountStats(account, req.user.id);
        results.push({
          id: account.id,
          title: account.channel_title,
          synced: true,
          videos: result.videos,
          warning: result.warning
        });
      } catch (error) {
        results.push({
          id: account.id,
          title: account.channel_title,
          synced: false,
          error: withMigrationHint(error)
        });
      }
    }
    res.json({
      results,
      synced: results.filter(result => result.synced).length,
      failed: results.filter(result => !result.synced).length
    });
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

function normalizeProxyCountry(value) {
  const country = String(value || '').trim();
  if (!country) return null;
  if (!/^[a-z]{2}$/i.test(country)) {
    throw new Error('Country must be a 2-letter ISO code such as VN or US');
  }
  return country.toUpperCase();
}

router.post('/api/proxies', requireUser, async (req, res, next) => {
  try {
    const body = req.body || {};
    let type;
    try {
      type = normalizeProxyType(body.proxyType);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    let country;
    try {
      country = normalizeProxyCountry(body.country);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    const port = Number(body.port);
    if (!body.name?.trim() || !body.host?.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
      return res.status(400).json({ error: 'Name, host, and a valid port are required' });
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
      country,
      status: 'inactive'
    }).select('*').single();
    if (error) throw error;
    res.status(201).json(safeProxyRecord(data));
  } catch (error) {
    next(error);
  }
});

router.patch('/api/proxies/:id', requireUser, async (req, res, next) => {
  try {
    const body = req.body || {};
    const { data: existing, error: existingError } = await table('yt_proxies').select('*')
      .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (existingError) throw existingError;
    if (!existing) return res.status(404).json({ error: 'Proxy not found' });

    const update = {};
    let connectionChanged = false;
    if (body.name !== undefined) {
      const name = String(body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Proxy name is required' });
      update.name = name;
    }
    if (body.proxyType !== undefined) {
      try {
        update.proxy_type = normalizeProxyType(body.proxyType);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
      if (update.proxy_type !== existing.proxy_type) connectionChanged = true;
    }
    if (body.host !== undefined) {
      const host = String(body.host || '').trim();
      if (!/^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])$/.test(host)) {
        return res.status(400).json({ error: 'Proxy host is invalid' });
      }
      update.host = host;
      if (host !== existing.host) connectionChanged = true;
    }
    if (body.port !== undefined) {
      const port = Number(body.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return res.status(400).json({ error: 'A valid port is required' });
      }
      update.port = port;
      if (port !== existing.port) connectionChanged = true;
    }
    if (body.username !== undefined || body.password !== undefined) {
      const username = String(body.username || '');
      const password = String(body.password || '');
      if (Boolean(username) !== Boolean(password)) {
        return res.status(400).json({ error: 'Proxy username and password must both be provided' });
      }
      update.username_encrypted = username ? encryptSecret(username) : null;
      update.password_encrypted = password ? encryptSecret(password) : null;
      connectionChanged = true;
    }
    if (body.country !== undefined) {
      try {
        update.country = normalizeProxyCountry(body.country);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }
    if (!Object.keys(update).length) return res.status(400).json({ error: 'Nothing to update' });

    const nextType = update.proxy_type || existing.proxy_type;
    const nextHost = update.host || existing.host;
    const nextPort = update.port || existing.port;
    try {
      const parsed = new URL(`${nextType}://${nextHost}:${nextPort}`);
      if (!parsed.hostname || parsed.port !== String(nextPort)) throw new Error('Invalid proxy endpoint');
    } catch {
      return res.status(400).json({ error: 'Proxy host is invalid' });
    }
    if (connectionChanged) {
      update.status = 'inactive';
      update.last_checked_at = null;
    }
    const { data, error } = await table('yt_proxies').update(update)
      .eq('id', req.params.id).eq('user_id', req.user.id).select('*').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Proxy not found' });
    res.json(safeProxyRecord(data));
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

function socialErrorHint(error) {
  const message = error?.message || 'Request failed';
  if (/yt_x_oauth_states|x_user_id|encrypted_access_token|token_expiry|yt_x_accounts\.scopes/.test(message)) {
    return `${message}. Apply supabase/migrations/013_youtube_manager_x_oauth.sql in the Supabase SQL Editor first.`;
  }
  if (/yt_x_tasks/.test(message)) {
    return `${message}. Apply supabase/migrations/012_youtube_manager_x_tasks.sql in the Supabase SQL Editor first.`;
  }
  if (/yt_x_accounts|yt_browser_profiles/.test(message)) {
    return `${message}. Apply supabase/migrations/011_youtube_manager_browser_x_accounts.sql in the Supabase SQL Editor first.`;
  }
  return message;
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'profile';
}

function normalizeStartUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('Start URL is invalid');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Start URL must be an http(s) URL');
  }
  return parsed.toString();
}

function defaultStartUrl(kind) {
  if (kind === 'x') return 'https://x.com/i/flow/login';
  if (kind === 'generic') return 'https://www.google.com/';
  return 'https://accounts.google.com/';
}

// ---- Live Chromium ---------------------------------------------------------

router.get('/api/browser/status', requireUser, (_req, res) => res.json(browserStatus()));

router.get('/api/browser/sessions', requireUser, (req, res) => {
  res.json(listBrowserSessions(req.user.id));
});

router.post('/api/browser/sessions', requireUser, async (req, res, next) => {
  try {
    const body = req.body || {};
    const profileKey = String(body.profileKey || '').trim();
    if (!profileKey) return res.status(400).json({ error: 'profileKey is required' });
    const startUrl = normalizeStartUrl(body.startUrl);
    const proxy = body.proxyId ? await proxyForId(body.proxyId, req.user.id) : null;
    const session = await startBrowserSession({
      userId: req.user.id,
      profileKey,
      kind: body.kind,
      startUrl,
      proxy
    });
    res.status(201).json(session);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.post('/api/browser/sessions/:id/stop', requireUser, async (req, res, next) => {
  try {
    const stopped = await stopBrowserSession(req.params.id, req.user.id);
    if (!stopped) return res.status(404).json({ error: 'Browser session not found' });
    res.json({ stopped: true });
  } catch (error) {
    next(error);
  }
});

router.post('/api/browser/plain', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    let profileKey = String(body.profileKey || '').trim();
    let startUrl = null;
    let kind = body.kind || 'generic';
    let proxyId = body.proxyId || null;
    if (body.profileId) {
      const { data: profileRow, error: profileError } = await table('yt_browser_profiles').select('*')
        .eq('id', body.profileId).eq('user_id', req.user.id).maybeSingle();
      if (profileError) throw profileError;
      if (!profileRow) return res.status(404).json({ error: 'Profile not found' });
      profileKey = profileRow.profile_key;
      kind = profileRow.kind;
      startUrl = profileRow.start_url;
      proxyId = profileRow.proxy_id || null;
    }
    if (!profileKey) return res.status(400).json({ error: 'profileKey or profileId is required' });
    if (body.startUrl) startUrl = normalizeStartUrl(body.startUrl);
    const proxy = proxyId ? await proxyForId(proxyId, req.user.id) : null;
    const result = await openPlainBrowser({
      userId: req.user.id,
      profileKey,
      startUrl: startUrl || defaultStartUrl(kind),
      proxy
    });
    res.status(201).json(result);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.get('/api/browser/profiles', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_browser_profiles').select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.post('/api/browser/profiles', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.name?.trim()) return res.status(400).json({ error: 'Profile name is required' });
    let startUrl = null;
    try {
      startUrl = normalizeStartUrl(body.startUrl);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    if (body.proxyId) {
      const proxy = await proxyForId(body.proxyId, req.user.id);
      if (!proxy) return res.status(404).json({ error: 'Proxy not found' });
    }
    const { data, error } = await table('yt_browser_profiles').insert({
      user_id: req.user.id,
      name: body.name.trim(),
      kind: body.kind || 'google',
      profile_key: `${slugify(body.name)}-${randomBytes(3).toString('hex')}`,
      start_url: startUrl,
      proxy_id: body.proxyId || null,
      notes: body.notes?.trim() || null
    }).select('*').single();
    if (error) throw error;
    res.status(201).json(data);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.patch('/api/browser/profiles/:id', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    const update = { updated_at: new Date().toISOString() };
    if (body.name !== undefined) {
      if (!String(body.name).trim()) return res.status(400).json({ error: 'Profile name is required' });
      update.name = String(body.name).trim();
    }
    if (body.kind !== undefined) update.kind = String(body.kind);
    if (body.startUrl !== undefined) {
      try {
        update.start_url = normalizeStartUrl(body.startUrl);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }
    if (body.proxyId !== undefined) {
      if (body.proxyId) await proxyForId(body.proxyId, req.user.id);
      update.proxy_id = body.proxyId || null;
    }
    if (body.notes !== undefined) update.notes = body.notes?.trim() || null;
    const { data, error } = await table('yt_browser_profiles').update(update)
      .eq('id', req.params.id).eq('user_id', req.user.id).select('*').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Profile not found' });
    res.json(data);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.delete('/api/browser/profiles/:id', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_browser_profiles').delete()
      .eq('id', req.params.id).eq('user_id', req.user.id).select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Profile not found' });
    res.json({ deleted: true });
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

// ---- X (Twitter) accounts --------------------------------------------------

function publicXAccount(account) {
  const {
    password_encrypted,
    email_password_encrypted,
    encrypted_access_token,
    encrypted_refresh_token,
    ...safe
  } = account;
  return {
    ...safe,
    hasPassword: Boolean(password_encrypted),
    hasEmailPassword: Boolean(email_password_encrypted),
    connected: Boolean(encrypted_access_token),
    hasRefreshToken: Boolean(encrypted_refresh_token)
  };
}

function normalizeHandle(value) {
  return String(value || '').trim().replace(/^@+/, '');
}

function xTokenFields(tokens) {
  return {
    encrypted_access_token: encryptSecret(tokens.access_token),
    token_expiry: tokens.expires_in
      ? new Date(Date.now() + Number(tokens.expires_in) * 1000).toISOString()
      : null,
    scopes: tokens.scope ? tokens.scope.split(' ') : []
  };
}

async function connectXAccount({ userId, accountId, me, tokens }) {
  const handle = me.username;
  const fields = {
    ...xTokenFields(tokens),
    x_user_id: String(me.id),
    display_name: me.name || null,
    status: 'connected',
    updated_at: new Date().toISOString()
  };
  if (handle) fields.handle = handle;
  if (tokens.refresh_token) fields.encrypted_refresh_token = encryptSecret(tokens.refresh_token);

  let target = null;
  if (accountId) {
    const { data, error } = await table('yt_x_accounts').select('id')
      .eq('id', accountId).eq('user_id', userId).maybeSingle();
    if (error) throw error;
    if (!data) throw new Error('X account not found');
    target = data;
  } else {
    const { data: rows, error } = await table('yt_x_accounts')
      .select('id,handle,x_user_id').eq('user_id', userId);
    if (error) throw error;
    target = (rows || []).find(row => row.x_user_id === String(me.id)
      || (handle && row.handle && row.handle.toLowerCase() === handle.toLowerCase())) || null;
  }

  if (target) {
    const { data, error } = await table('yt_x_accounts').update(fields)
      .eq('id', target.id).eq('user_id', userId).select('id,handle').maybeSingle();
    if (error?.code === '23505') throw new Error('That X handle is already used by another account row');
    if (error) throw error;
    if (!data) throw new Error('X account not found');
    return data;
  }

  const { data, error } = await table('yt_x_accounts').insert({
    user_id: userId,
    handle: handle || `x-${me.id}`,
    ...fields
  }).select('id,handle').single();
  if (error?.code === '23505') throw new Error('That X handle is already used by another account row');
  if (error) throw error;
  return data;
}

router.get('/api/x/oauth/start', requireUser, async (req, res) => {
  try {
    if (!integrationStatus().xOAuth) {
      return res.status(400).json({
        error: 'X OAuth is not configured. Set X_CLIENT_ID, X_CLIENT_SECRET, and X_REDIRECT_URI in Settings (or in backend/.env and restart the backend).'
      });
    }
    const accountId = req.query.accountId ? String(req.query.accountId) : null;
    if (accountId) {
      const { data, error } = await table('yt_x_accounts').select('id')
        .eq('id', accountId).eq('user_id', req.user.id).maybeSingle();
      if (error) throw error;
      if (!data) return res.status(404).json({ error: 'X account not found' });
    }
    const { url } = await createXOAuthRequest({ userId: req.user.id, accountId });
    res.json({ url });
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.get('/api/x/oauth/callback', async (req, res) => {
  const frontend = new URL('/x', config.frontendUrl);
  try {
    const { state, code, error: oauthError } = req.query;
    if (oauthError) {
      frontend.searchParams.set('xoauth', 'denied');
      return res.redirect(frontend.toString());
    }
    const stateRow = await consumeXOAuthRequest(String(state || ''));
    if (!stateRow) {
      frontend.searchParams.set('xoauth', 'failed');
      frontend.searchParams.set('reason', 'OAuth state is invalid or expired');
      return res.redirect(frontend.toString());
    }
    if (!code) throw new Error('X did not return an authorization code');

    const tokens = await exchangeXAuthorizationCode({ code: String(code), verifier: stateRow.code_verifier });
    const me = await fetchXMe(tokens.access_token);
    const account = await connectXAccount({
      userId: stateRow.user_id,
      accountId: stateRow.x_account_id,
      me,
      tokens
    });
    frontend.searchParams.set('xoauth', 'connected');
    frontend.searchParams.set('handle', account.handle || me.username || '');
    res.redirect(frontend.toString());
  } catch (error) {
    frontend.searchParams.set('xoauth', 'failed');
    frontend.searchParams.set('reason', String(socialErrorHint(error)).slice(0, 300));
    res.redirect(frontend.toString());
  }
});

router.get('/api/x/accounts', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_x_accounts').select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json((data || []).map(publicXAccount));
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.post('/api/x/accounts', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    const handle = normalizeHandle(body.handle);
    if (!handle) return res.status(400).json({ error: 'X username is required' });
    if (handle.length > 50) return res.status(400).json({ error: 'X username is too long' });
    if (body.proxyId) await proxyForId(body.proxyId, req.user.id);
    const { data, error } = await table('yt_x_accounts').insert({
      user_id: req.user.id,
      handle,
      email: body.email?.trim() || null,
      display_name: body.displayName?.trim() || null,
      password_encrypted: body.password ? encryptSecret(body.password) : null,
      email_password_encrypted: body.emailPassword ? encryptSecret(body.emailPassword) : null,
      proxy_id: body.proxyId || null,
      notes: body.notes?.trim() || null,
      status: 'active'
    }).select('*').single();
    if (error?.code === '23505') return res.status(409).json({ error: 'This X username already exists' });
    if (error) throw error;
    res.status(201).json(publicXAccount(data));
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.patch('/api/x/accounts/:id', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    const update = { updated_at: new Date().toISOString() };
    if (body.handle !== undefined) {
      const handle = normalizeHandle(body.handle);
      if (!handle) return res.status(400).json({ error: 'X username is required' });
      update.handle = handle;
    }
    if (body.email !== undefined) update.email = body.email?.trim() || null;
    if (body.displayName !== undefined) update.display_name = body.displayName?.trim() || null;
    if (body.status !== undefined) update.status = String(body.status);
    if (body.notes !== undefined) update.notes = body.notes?.trim() || null;
    if (body.password) update.password_encrypted = encryptSecret(body.password);
    if (body.emailPassword) update.email_password_encrypted = encryptSecret(body.emailPassword);
    if (body.proxyId !== undefined) {
      if (body.proxyId) await proxyForId(body.proxyId, req.user.id);
      update.proxy_id = body.proxyId || null;
    }
    const { data, error } = await table('yt_x_accounts').update(update)
      .eq('id', req.params.id).eq('user_id', req.user.id).select('*').maybeSingle();
    if (error?.code === '23505') return res.status(409).json({ error: 'This X username already exists' });
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'X account not found' });
    res.json(publicXAccount(data));
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.delete('/api/x/accounts/:id', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_x_accounts').delete()
      .eq('id', req.params.id).eq('user_id', req.user.id).select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'X account not found' });
    res.json({ deleted: true });
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.post('/api/x/accounts/:id/disconnect', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_x_accounts').update({
      encrypted_access_token: null,
      encrypted_refresh_token: null,
      token_expiry: null,
      x_user_id: null,
      status: 'disconnected',
      updated_at: new Date().toISOString()
    }).eq('id', req.params.id).eq('user_id', req.user.id).select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'X account not found' });
    res.json({ disconnected: true });
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

// ---- X post tasks ----------------------------------------------------------

router.get('/api/x/tasks', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_x_tasks').select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) throw error;
    res.json(data || []);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.post('/api/x/tasks', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    const accountId = body.accountId || body.xAccountId;
    if (!accountId) return res.status(400).json({ error: 'Select an X account' });

    const content = String(body.content ?? '').trim();
    if (content.length > 25000) {
      return res.status(400).json({ error: 'X post text is too long (maximum 25,000 characters)' });
    }
    const videoId = body.videoId || null;
    if (!content && !videoId) {
      return res.status(400).json({ error: 'Add post text or attach a video' });
    }

    const { data: account, error: accountError } = await table('yt_x_accounts').select('id,handle,encrypted_access_token')
      .eq('id', accountId).eq('user_id', req.user.id).maybeSingle();
    if (accountError) throw accountError;
    if (!account) return res.status(400).json({ error: 'X account is not owned by this user' });
    if (!account.encrypted_access_token) {
      return res.status(400).json({ error: `X account @${account.handle} is not connected to the X API. Connect it from the X accounts tab first.` });
    }

    if (videoId) {
      const { data: video, error: videoError } = await table('yt_videos').select('id,file_path')
        .eq('id', videoId).eq('user_id', req.user.id).maybeSingle();
      if (videoError) throw videoError;
      if (!video) return res.status(400).json({ error: 'Video is not owned by this user' });
      if (!video.file_path) {
        return res.status(400).json({ error: 'This video has not been uploaded to storage yet' });
      }
    }

    let scheduledAt = null;
    if (body.scheduledAt) {
      const parsed = new Date(body.scheduledAt);
      if (Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ error: 'Scheduled time is invalid' });
      }
      scheduledAt = parsed.toISOString();
    }

    const { data, error } = await table('yt_x_tasks').insert({
      user_id: req.user.id,
      x_account_id: accountId,
      content,
      video_id: videoId,
      scheduled_at: scheduledAt,
      status: 'pending'
    }).select('*').single();
    if (error) throw error;
    res.status(201).json(data);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.post('/api/x/tasks/:id/cancel', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_x_tasks')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .eq('status', 'pending')
      .select('*')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Pending X task not found' });
    res.json(data);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.post('/api/x/tasks/:id/retry', requireUser, async (req, res) => {
  try {
    const { data, error } = await table('yt_x_tasks')
      .update({
        status: 'pending',
        retry_count: 0,
        last_error: null,
        updated_at: new Date().toISOString()
      })
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .eq('status', 'failed')
      .select('*')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Failed X task not found' });
    res.json(data);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

router.patch('/api/x/tasks/:id', requireUser, async (req, res) => {
  try {
    const body = req.body || {};
    const { data: task, error } = await table('yt_x_tasks').select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!task) return res.status(404).json({ error: 'X task not found' });
    if (!['pending', 'failed'].includes(task.status)) {
      return res.status(409).json({ error: 'Only pending or failed tasks can be edited' });
    }

    const update = {};
    if (body.accountId !== undefined || body.xAccountId !== undefined) {
      const accountId = body.accountId || body.xAccountId;
      const { data: account, error: accountError } = await table('yt_x_accounts').select('id,handle,encrypted_access_token')
        .eq('id', accountId)
        .eq('user_id', req.user.id)
        .maybeSingle();
      if (accountError) throw accountError;
      if (!account) return res.status(400).json({ error: 'X account is not owned by this user' });
      if (!account.encrypted_access_token) {
        return res.status(400).json({ error: `X account @${account.handle} is not connected to the X API. Connect it from the X accounts tab first.` });
      }
      update.x_account_id = accountId;
    }

    const content = body.content !== undefined
      ? String(body.content ?? '').trim()
      : String(task.content || '').trim();
    if (content.length > 25000) {
      return res.status(400).json({ error: 'X post text is too long (maximum 25,000 characters)' });
    }
    if (body.content !== undefined) update.content = content;

    const videoId = body.videoId !== undefined ? (body.videoId || null) : task.video_id;
    if (body.videoId !== undefined) {
      if (videoId) {
        const { data: video, error: videoError } = await table('yt_videos').select('id,file_path')
          .eq('id', videoId)
          .eq('user_id', req.user.id)
          .maybeSingle();
        if (videoError) throw videoError;
        if (!video) return res.status(400).json({ error: 'Video is not owned by this user' });
        if (!video.file_path) {
          return res.status(400).json({ error: 'This video has not been uploaded to storage yet' });
        }
      }
      update.video_id = videoId;
    }
    if (!content && !videoId) {
      return res.status(400).json({ error: 'Add post text or attach a video' });
    }

    if (body.scheduledAt !== undefined) {
      if (body.scheduledAt) {
        const parsed = new Date(body.scheduledAt);
        if (Number.isNaN(parsed.getTime())) {
          return res.status(400).json({ error: 'Scheduled time is invalid' });
        }
        update.scheduled_at = parsed.toISOString();
      } else {
        update.scheduled_at = null;
      }
    }
    if (!Object.keys(update).length) {
      return res.status(400).json({ error: 'No task changes were provided' });
    }

    update.updated_at = new Date().toISOString();
    const { data: updated, error: updateError } = await table('yt_x_tasks').update(update)
      .eq('id', task.id)
      .eq('user_id', req.user.id)
      .select('*')
      .single();
    if (updateError) throw updateError;
    res.json(updated);
  } catch (error) {
    res.status(400).json({ error: socialErrorHint(error) });
  }
});

// ---- Account table (YouTube + X) -------------------------------------------

const ACCOUNT_TABLE_MIGRATION = 'supabase/migrations/015_youtube_manager_account_contacts.sql';

function accountTableHint(error) {
  const message = error?.message || 'Request failed';
  if (/is_dead|phone|email/i.test(message) && /column|schema cache/i.test(message)) {
    return `${message}. Apply ${ACCOUNT_TABLE_MIGRATION} in the Supabase SQL Editor first.`;
  }
  return socialErrorHint(error);
}

async function countCompletedPosts(tableName, column, accountId, userId) {
  const { count, error } = await table(tableName)
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq(column, accountId)
    .eq('status', 'completed');
  if (error) throw error;
  return count || 0;
}

function youtubeProfileKey(account) {
  return `yt-${account.channel_id || account.id}`;
}

function xProfileKey(account) {
  return `x-${String(account.handle || account.id).toLowerCase()}`;
}

function accountTableName(kind) {
  if (kind === 'youtube') return 'yt_accounts';
  if (kind === 'x') return 'yt_x_accounts';
  return null;
}

async function accountForTable(kind, id, userId) {
  const tableName = accountTableName(kind);
  if (!tableName) return null;
  const { data, error } = await table(tableName).select('*')
    .eq('id', id).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return data ? { tableName, account: data } : null;
}

router.get('/api/accounts/overview', requireUser, async (req, res) => {
  try {
    const [youtubeResult, xResult] = await Promise.all([
      table('yt_accounts').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }),
      table('yt_x_accounts').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false })
    ]);
    if (youtubeResult.error) throw youtubeResult.error;
    if (xResult.error) throw xResult.error;
    const youtubeAccounts = youtubeResult.data || [];
    const xAccounts = xResult.data || [];
    const [youtubePostCounts, xPostCounts] = await Promise.all([
      Promise.all(youtubeAccounts.map(account => countCompletedPosts('yt_upload_tasks', 'account_id', account.id, req.user.id))),
      Promise.all(xAccounts.map(account => countCompletedPosts('yt_x_tasks', 'x_account_id', account.id, req.user.id)))
    ]);
    res.json([
      ...youtubeAccounts.map((account, index) => ({
        kind: 'youtube',
        id: account.id,
        name: account.channel_title || account.channel_id,
        handle: account.custom_url || account.channel_id,
        thumbnail: account.channel_thumbnail,
        email: account.email || '',
        phone: account.phone || '',
        dead: Boolean(account.is_dead),
        status: account.status || 'disconnected',
        proxyId: account.proxy_id || null,
        createdAt: account.created_at,
        posts: youtubePostCounts[index],
        profileKey: youtubeProfileKey(account)
      })),
      ...xAccounts.map((account, index) => ({
        kind: 'x',
        id: account.id,
        name: account.display_name || account.handle,
        handle: `@${account.handle}`,
        thumbnail: null,
        email: account.email || '',
        phone: account.phone || '',
        dead: Boolean(account.is_dead),
        status: account.status || 'active',
        proxyId: account.proxy_id || null,
        createdAt: account.created_at,
        posts: xPostCounts[index],
        profileKey: xProfileKey(account)
      }))
    ]);
  } catch (error) {
    res.status(400).json({ error: accountTableHint(error) });
  }
});

router.patch('/api/accounts/overview/:kind/:id', requireUser, async (req, res) => {
  try {
    const found = await accountForTable(req.params.kind, req.params.id, req.user.id);
    if (!found) return res.status(404).json({ error: 'Account not found' });
    const body = req.body || {};
    const update = { updated_at: new Date().toISOString() };
    if (body.email !== undefined) update.email = String(body.email || '').trim() || null;
    if (body.phone !== undefined) update.phone = String(body.phone || '').trim() || null;
    if (body.dead !== undefined) update.is_dead = Boolean(body.dead);
    if (Object.keys(update).length === 1) return res.status(400).json({ error: 'Nothing to update' });
    const { error } = await table(found.tableName).update(update)
      .eq('id', found.account.id).eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ updated: true });
  } catch (error) {
    res.status(400).json({ error: accountTableHint(error) });
  }
});

router.post('/api/accounts/overview/:kind/:id/open', requireUser, async (req, res) => {
  try {
    const found = await accountForTable(req.params.kind, req.params.id, req.user.id);
    if (!found) return res.status(404).json({ error: 'Account not found' });
    const { account } = found;
    if (account.is_dead) {
      return res.status(400).json({ error: 'This account is marked as dead. Clear the Die flag before opening Chrome.' });
    }
    const isYoutube = req.params.kind === 'youtube';
    const proxy = await proxyForAccount(account, req.user.id);
    const result = await openPlainBrowser({
      userId: req.user.id,
      profileKey: isYoutube ? youtubeProfileKey(account) : xProfileKey(account),
      startUrl: isYoutube ? 'https://www.youtube.com/' : 'https://x.com/home',
      proxy
    });
    if (!isYoutube) {
      await table('yt_x_accounts')
        .update({ last_opened_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', account.id).eq('user_id', req.user.id);
    }
    res.status(201).json(result);
  } catch (error) {
    res.status(400).json({ error: accountTableHint(error) });
  }
});
