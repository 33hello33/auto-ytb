import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

export const supabaseConfigError = !supabaseUrl || !supabaseKey
  ? 'Supabase is not configured. Copy frontend/.env.example to frontend/.env and set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.'
  : null;

export const supabase = supabaseConfigError
  ? null
  : createClient(supabaseUrl, supabaseKey);

const nodeApiBase = import.meta.env.VITE_API_BASE_URL?.trim().replace(/\/+$/, '');
export const apiBase = nodeApiBase || (import.meta.env.DEV ? 'http://localhost:3001' : '');

export async function api(path, options = {}) {
  if (!supabase || !apiBase) {
    throw new Error(supabaseConfigError || 'Set VITE_API_BASE_URL to the deployed Node backend URL.');
  }

  const { data: { session } } = await supabase.auth.getSession();
  const response = await fetch(`${apiBase}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}),
      ...(options.headers || {})
    }
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Request failed');
  return response.json();
}
