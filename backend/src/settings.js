import { table } from './supabase.js';
import { config } from './config.js';
import { decryptSecret, encryptSecret } from './crypto.js';

const envDefaults = {
  googleClientId: config.googleClientId,
  googleClientSecret: config.googleClientSecret,
  googleRedirectUri: config.googleRedirectUri,
  xClientId: config.xClientId,
  xClientSecret: config.xClientSecret,
  xRedirectUri: config.xRedirectUri,
  r2AccountId: config.r2.accountId,
  r2AccessKeyId: config.r2.accessKeyId,
  r2SecretAccessKey: config.r2.secretAccessKey,
  r2BucketName: config.r2.bucketName,
  r2Region: config.r2.region
};

const fields = {
  googleClientId: { secret: false, apply: value => { config.googleClientId = value; } },
  googleClientSecret: { secret: true, apply: value => { config.googleClientSecret = value; } },
  googleRedirectUri: { secret: false, apply: value => { config.googleRedirectUri = value; } },
  xClientId: { secret: false, apply: value => { config.xClientId = value; } },
  xClientSecret: { secret: true, apply: value => { config.xClientSecret = value; } },
  xRedirectUri: { secret: false, apply: value => { config.xRedirectUri = value; } },
  r2AccountId: { secret: false, apply: value => { config.r2.accountId = value; } },
  r2AccessKeyId: { secret: true, apply: value => { config.r2.accessKeyId = value; } },
  r2SecretAccessKey: { secret: true, apply: value => { config.r2.secretAccessKey = value; } },
  r2BucketName: { secret: false, apply: value => { config.r2.bucketName = value; } },
  r2Region: { secret: false, apply: value => { config.r2.region = value || 'auto'; } }
};

export function isConfigured(value) {
  return Boolean(value) && !/^(replace|your_)/i.test(String(value).trim());
}

export function integrationStatus() {
  return {
    supabase: isConfigured(config.supabaseUrl) && isConfigured(config.supabaseServiceRoleKey),
    googleOAuth: isConfigured(config.googleClientId) && isConfigured(config.googleClientSecret) && isConfigured(config.googleRedirectUri),
    xOAuth: isConfigured(config.xClientId) && isConfigured(config.xClientSecret) && isConfigured(config.xRedirectUri),
    tokenEncryption: isConfigured(config.encryptionKey),
    storage: isConfigured(config.r2.accountId) && isConfigured(config.r2.accessKeyId)
      && isConfigured(config.r2.secretAccessKey) && isConfigured(config.r2.bucketName),
    scheduler: config.schedulerEnabled,
    googleRedirectUri: isConfigured(config.googleRedirectUri) ? config.googleRedirectUri : null,
    xRedirectUri: isConfigured(config.xRedirectUri) ? config.xRedirectUri : null
  };
}

export function settingsSnapshot() {
  return {
    googleClientId: isConfigured(config.googleClientId) ? config.googleClientId : '',
    googleRedirectUri: isConfigured(config.googleRedirectUri) ? config.googleRedirectUri : '',
    hasGoogleClientSecret: isConfigured(config.googleClientSecret),
    xClientId: isConfigured(config.xClientId) ? config.xClientId : '',
    xRedirectUri: isConfigured(config.xRedirectUri) ? config.xRedirectUri : '',
    hasXClientSecret: isConfigured(config.xClientSecret),
    r2AccountId: isConfigured(config.r2.accountId) ? config.r2.accountId : '',
    r2BucketName: isConfigured(config.r2.bucketName) ? config.r2.bucketName : '',
    r2Region: config.r2.region || 'auto',
    hasR2AccessKeyId: isConfigured(config.r2.accessKeyId),
    hasR2SecretAccessKey: isConfigured(config.r2.secretAccessKey)
  };
}

function applyValue(key, value) {
  fields[key].apply(value || envDefaults[key] || null);
}

export async function loadSettings() {
  const { data, error } = await table('yt_app_settings').select('name,value');
  if (error) throw error;
  const stored = {};
  for (const row of data || []) {
    const field = fields[row.name];
    if (!field) continue;
    try {
      stored[row.name] = field.secret ? decryptSecret(row.value) : row.value;
    } catch {
      // Skip values that cannot be decrypted, e.g. after TOKEN_ENCRYPTION_KEY changed.
    }
  }
  for (const key of Object.keys(fields)) applyValue(key, stored[key]);
  return stored;
}

export async function saveSettings(body, userId) {
  const rows = [];
  const removals = [];
  for (const [key, field] of Object.entries(fields)) {
    if (!(key in body)) continue;
    const value = typeof body[key] === 'string' ? body[key].trim() : '';
    if (!value) {
      removals.push(key);
      continue;
    }
    if (['googleRedirectUri', 'xRedirectUri'].includes(key) && !/^https?:\/\/\S+$/i.test(value)) {
      throw new Error('Redirect URIs must be http(s) URLs');
    }
    if (/^(replace|your_)/i.test(value)) {
      throw new Error(`The value for ${key} still looks like a placeholder`);
    }
    let storedValue = value;
    if (field.secret) {
      try {
        storedValue = encryptSecret(value);
      } catch (error) {
        throw new Error(`${error.message}. Set TOKEN_ENCRYPTION_KEY in backend/.env (64 hex characters or 32-byte base64) to store secrets in the database.`);
      }
    }
    rows.push({ name: key, value: storedValue, updated_by: userId, updated_at: new Date().toISOString() });
  }
  if (rows.length) {
    const { error } = await table('yt_app_settings').upsert(rows, { onConflict: 'name' });
    if (error) throw error;
  }
  if (removals.length) {
    const { error } = await table('yt_app_settings').delete().in('name', removals);
    if (error) throw error;
  }
  return loadSettings();
}
