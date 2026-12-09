import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

export const supabaseConfigError = !supabaseUrl || !supabaseKey
  ? 'Supabase is not configured. Copy frontend/.env.example to frontend/.env and set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.'
  : null;

export const supabase = supabaseConfigError
  ? null
  : createClient(supabaseUrl, supabaseKey);

export const apiBase = import.meta.env.VITE_SUPABASE_FUNCTION_URL
  || (supabaseUrl ? `${supabaseUrl}/functions/v1/api` : '');

export async function api(path, options = {}) {
  if (!supabase || !apiBase) {
    throw new Error(supabaseConfigError || 'Supabase API URL is not configured.');
  }

  const { data: { session } } = await supabase.auth.getSession();
  const functionPath = path.replace(/^\/api(?=\/|$)/, '');
  const response = await fetch(`${apiBase}${functionPath}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
      ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}),
      ...(options.headers || {})
    }
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Request failed');
  return response.json();
}
