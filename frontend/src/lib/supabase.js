import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

export const supabase = supabaseUrl && supabaseKey
  ? createClient(supabaseUrl, supabaseKey)
  : null;

const nodeApiBase = import.meta.env.VITE_API_BASE_URL?.trim().replace(/\/+$/, '');
export const apiBase = nodeApiBase || (import.meta.env.DEV ? 'http://localhost:3001' : '');

const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

async function authHeaders() {
  if (!supabase) return {};
  try {
    const session = (await supabase.auth.getSession()).data?.session;
    return session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {};
  } catch {
    return {};
  }
}

export async function api(path, options = {}) {
  if (!apiBase) {
    throw new Error('Set VITE_API_BASE_URL to the deployed Node backend URL.');
  }

  const method = (options.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' || method === 'HEAD' ? 3 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const auth = await authHeaders();
    let response;
    try {
      response = await fetch(`${apiBase}${path}`, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          ...auth,
          ...(options.headers || {})
        }
      });
    } catch {
      if (attempt + 1 < maxAttempts) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      break;
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || `Request failed (${response.status})`);
    }
    if (response.status === 204) return null;
    return response.json();
  }
  throw new Error(`Could not reach the backend at ${apiBase}. Check that the backend is running, then try again.`);
}

export async function authToken() {
  if (!supabase) return '';
  try {
    const { data } = await supabase.auth.getSession();
    return data?.session?.access_token || '';
  } catch {
    return '';
  }
}

export function websocketUrl(path) {
  if (!apiBase) throw new Error('Set VITE_API_BASE_URL to the deployed Node backend URL.');
  return `${apiBase.replace(/^http/, 'ws')}${path}`;
}
