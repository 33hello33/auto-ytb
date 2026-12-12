import { createClient } from '@supabase/supabase-js';
import { config } from './config.js';

export const supabase = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false }
});

let localUser = null;

export function setLocalUser(user) {
  localUser = user;
}

export function getLocalUser() {
  return localUser;
}

export async function requireUser(req, res, next) {
  const authorization = req.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token) {
    if (localUser) {
      req.user = localUser;
      return next();
    }
    return res.status(401).json({ error: 'Missing bearer token' });
  }

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) {
    if (localUser) {
      req.user = localUser;
      return next();
    }
    return res.status(401).json({ error: 'Invalid session' });
  }
  req.user = data.user;
  next();
}

export function table(name) {
  return supabase.schema('youtube_manager').from(name);
}
