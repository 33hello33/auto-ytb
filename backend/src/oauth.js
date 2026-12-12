import { GoogleApis, google } from 'googleapis';
import crypto from 'node:crypto';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { config } from './config.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { table } from './supabase.js';

const socksAgents = new Map();

function socksProxyAgent(proxyUrl) {
  if (!proxyUrl) return null;
  let protocol;
  try {
    protocol = new URL(proxyUrl).protocol;
  } catch {
    return null;
  }
  if (protocol !== 'socks5:' && protocol !== 'socks:') return null;
  if (!socksAgents.has(proxyUrl)) socksAgents.set(proxyUrl, new SocksProxyAgent(proxyUrl));
  return socksAgents.get(proxyUrl);
}

export function oauthClient(proxyUrl, credentials = {}) {
  const client = new google.auth.OAuth2(
    credentials.clientId || config.googleClientId,
    credentials.clientSecret || config.googleClientSecret,
    credentials.redirectUri || config.googleRedirectUri
  );
  const agent = socksProxyAgent(proxyUrl);
  if (agent) {
    client.transporter.defaults = { ...client.transporter.defaults, agent };
  } else if (proxyUrl) {
    client.transporter.defaults = {
      ...client.transporter.defaults,
      proxy: proxyUrl
    };
  }
  return client;
}

export function youtubeClient(oauth2Client, proxyUrl) {
  const googleApis = new GoogleApis();
  const agent = socksProxyAgent(proxyUrl);
  if (agent) {
    googleApis.options({ agent });
  } else if (proxyUrl) {
    googleApis.options({ proxy: proxyUrl });
  }
  return googleApis.youtube({ version: 'v3', auth: oauth2Client });
}

export async function createOAuthState(userId, googleClientId = null) {
  const { error: cleanupError } = await table('yt_oauth_states')
    .delete()
    .lte('expires_at', new Date().toISOString());
  if (cleanupError) throw cleanupError;
  const state = crypto.randomBytes(32).toString('base64url');
  const stateHash = crypto.createHash('sha256').update(state).digest('hex');
  const row = {
    state_hash: stateHash,
    user_id: userId,
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
  };
  if (googleClientId) row.google_client_id = googleClientId;
  const { error } = await table('yt_oauth_states').insert(row);
  if (error) throw error;
  return state;
}

export async function consumeOAuthState(state) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
  const stateHash = crypto.createHash('sha256').update(state).digest('hex');
  const { data, error } = await table('yt_oauth_states')
    .delete()
    .eq('state_hash', stateHash)
    .gt('expires_at', new Date().toISOString())
    .select('*')
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return { userId: data.user_id, googleClientId: data.google_client_id || null };
}

export async function resolveGoogleCredentials({ userId, clientRowId = null }) {
  const fallback = {
    clientId: config.googleClientId,
    clientSecret: config.googleClientSecret,
    redirectUri: config.googleRedirectUri
  };
  if (!clientRowId) return fallback;
  const { data, error } = await table('yt_oauth_clients').select('*')
    .eq('id', clientRowId).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('The selected Google OAuth client was not found');
  return {
    id: data.id,
    name: data.name,
    clientId: data.client_id,
    clientSecret: decryptSecret(data.client_secret_encrypted),
    redirectUri: data.redirect_uri || config.googleRedirectUri
  };
}

export async function syncChannels(userId, oauth2Client, connectionId, proxyUrl) {
  const youtube = youtubeClient(oauth2Client, proxyUrl);
  const channels = [];
  let pageToken;
  do {
    const response = await youtube.channels.list({
      part: ['snippet'],
      mine: true,
      maxResults: 50,
      pageToken
    });
    channels.push(...(response.data.items || []));
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);
  for (const channel of channels) {
    const snippet = channel.snippet || {};
    await table('yt_accounts').upsert({
      user_id: userId,
      oauth_connection_id: connectionId,
      channel_id: channel.id,
      channel_title: snippet.title,
      channel_description: snippet.description,
      channel_thumbnail: snippet.thumbnails?.default?.url,
      custom_url: snippet.customUrl,
      country: snippet.country,
      default_language: snippet.defaultLanguage,
      status: 'connected',
      last_sync_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id,channel_id' });
  }
  const channelIds = new Set(channels.map(channel => channel.id));
  const { data: accounts, error } = await table('yt_accounts')
    .select('id,channel_id')
    .eq('user_id', userId)
    .eq('oauth_connection_id', connectionId);
  if (error) throw error;
  for (const account of accounts || []) {
    if (!channelIds.has(account.channel_id)) {
      const { error: updateError } = await table('yt_accounts')
        .update({ status: 'access_lost', updated_at: new Date().toISOString() })
        .eq('id', account.id)
        .eq('user_id', userId);
      if (updateError) throw updateError;
    }
  }
  return channels;
}

async function findAccountChannel(account, oauth2Client, proxyUrl) {
  const youtube = youtubeClient(oauth2Client, proxyUrl);
  let pageToken;
  do {
    const response = await youtube.channels.list({
      part: ['snippet'],
      mine: true,
      maxResults: 50,
      pageToken
    });
    const match = (response.data.items || []).find(channel => channel.id === account.channel_id);
    if (match) return match;
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);
  return null;
}

export async function syncAccountChannel(account, oauth2Client, proxyUrl) {
  const channel = await findAccountChannel(account, oauth2Client, proxyUrl);
  const now = new Date().toISOString();
  if (!channel) {
    const { error } = await table('yt_accounts')
      .update({ status: 'access_lost', updated_at: now })
      .eq('id', account.id)
      .eq('user_id', account.user_id);
    if (error) throw error;
    return false;
  }
  const snippet = channel.snippet || {};
  const { error } = await table('yt_accounts').update({
    channel_title: snippet.title,
    channel_description: snippet.description,
    channel_thumbnail: snippet.thumbnails?.default?.url,
    custom_url: snippet.customUrl,
    country: snippet.country,
    default_language: snippet.defaultLanguage,
    status: 'connected',
    last_sync_at: now,
    updated_at: now
  }).eq('id', account.id).eq('user_id', account.user_id);
  if (error) throw error;
  return true;
}

export function encryptedTokens(tokens, previousRefreshToken = null) {
  return {
    access: encryptSecret(tokens.access_token),
    refresh: tokens.refresh_token
      ? encryptSecret(tokens.refresh_token)
      : previousRefreshToken,
    expiry: tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : null,
    scopes: tokens.scope ? tokens.scope.split(' ') : []
  };
}
