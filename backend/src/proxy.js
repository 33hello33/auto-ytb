import { decryptSecret } from './crypto.js';
import { table } from './supabase.js';
import { buildProxyUrl, safeProxyRecord } from './proxyUrl.js';

export { safeProxyRecord };

export async function proxyForAccount(account, userId) {
  if (!account.proxy_id) return null;
  const { data: proxy, error } = await table('yt_proxies')
    .select('*')
    .eq('id', account.proxy_id)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  if (!proxy) throw new Error('Assigned proxy was not found for this channel');
  const username = decryptSecret(proxy.username_encrypted);
  const password = decryptSecret(proxy.password_encrypted);
  const { url } = buildProxyUrl({
    proxyType: proxy.proxy_type,
    host: proxy.host,
    port: proxy.port,
    username,
    password
  });
  return { id: proxy.id, url };
}
