import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: resolve(backendRoot, '.env') });

const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const keyRole = (() => {
  const payload = serviceRoleKey?.split('.')[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).role ?? null;
  } catch {
    return null;
  }
})();
if (serviceRoleKey && serviceRoleKey.startsWith('sb_publishable_')) {
  console.warn('SUPABASE_SERVICE_ROLE_KEY looks like a publishable key; use the service role key or the youtube_manager schema will reject backend queries.');
} else if (keyRole && keyRole !== 'service_role') {
  console.warn(`SUPABASE_SERVICE_ROLE_KEY has role "${keyRole}"; use the service role key or the youtube_manager schema will reject backend queries.`);
}

const port = Number(process.env.PORT || 3001);

export const config = {
  port,
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
  supabaseUrl: process.env.SUPABASE_URL,
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
  googleClientId: process.env.GOOGLE_CLIENT_ID,
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
  googleRedirectUri: process.env.GOOGLE_REDIRECT_URI,
  xClientId: process.env.X_CLIENT_ID,
  xClientSecret: process.env.X_CLIENT_SECRET,
  xRedirectUri: process.env.X_REDIRECT_URI || `http://localhost:${port}/api/x/oauth/callback`,
  encryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
  r2: {
    accountId: process.env.R2_ACCOUNT_ID,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucketName: process.env.R2_BUCKET_NAME,
    region: process.env.R2_REGION || 'auto'
  },
  schedulerEnabled: process.env.SCHEDULER_ENABLED !== 'false',
  schedulerIntervalMs: Number(process.env.SCHEDULER_INTERVAL_MS || 30000),
  localAuth: /^(1|true|yes)$/i.test(process.env.LOCAL_AUTH || '')
};
