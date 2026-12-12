import { supabase, table } from './supabase.js';

export async function resolveLocalUser() {
  const preferredEmail = String(process.env.LOCAL_USER_EMAIL || '').trim().toLowerCase();
  const { data, error } = await supabase.auth.admin.listUsers({ page: 1, perPage: 200 });
  if (error) throw error;
  const users = data?.users || [];
  if (!users.length) {
    throw new Error('LOCAL_AUTH is enabled but there are no Supabase Auth users. Create one in Supabase → Authentication → Users.');
  }

  if (preferredEmail) {
    const match = users.find(user => String(user.email || '').toLowerCase() === preferredEmail);
    if (!match) {
      throw new Error(`LOCAL_AUTH is enabled but no Supabase Auth user matches LOCAL_USER_EMAIL=${preferredEmail}.`);
    }
    return { id: match.id, email: match.email };
  }

  const { data: ownedRows } = await table('yt_accounts').select('user_id').limit(1000);
  const owners = [...new Set((ownedRows || []).map(row => row.user_id))];
  if (owners.length === 1) {
    const owner = users.find(user => user.id === owners[0]);
    if (owner) return { id: owner.id, email: owner.email };
  }

  const owner = [...users].sort((a, b) => new Date(b.last_sign_in_at || b.created_at) - new Date(a.last_sign_in_at || a.created_at))[0];
  console.warn(`LOCAL_AUTH is using the most recently active Supabase user (${owner.email}). Set LOCAL_USER_EMAIL in backend/.env to pin another account.`);
  return { id: owner.id, email: owner.email };
}
