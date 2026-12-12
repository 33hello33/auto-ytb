import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

export const supabase = supabaseUrl && supabaseKey
  ? createClient(supabaseUrl, supabaseKey)
  : null;

const nodeApiBase = import.meta.env.VITE_API_BASE_URL?.trim().replace(/\/+$/, '');
export const apiBase = nodeApiBase || (import.meta.env.DEV ? 'http://localhost:3001' : '');

export async function api(path, options = {}) {
  if (!apiBase) {
    throw new Error('Set VITE_API_BASE_URL to the deployed Node backend URL.');
  }

  const session = supabase ? (await supabase.auth.getSession()).data?.session : null;
  const response = await fetch(`${apiBase}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
      ...(options.headers || {})
    }
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Request failed');
  return response.json();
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
