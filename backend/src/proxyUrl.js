const SUPPORTED_PROXY_TYPES = ['http', 'https', 'socks5'];

export function normalizeProxyType(value) {
  const type = String(value ?? 'http').toLowerCase().replace(/^socks5h$/, 'socks5');
  if (!SUPPORTED_PROXY_TYPES.includes(type)) {
    throw new Error('Only HTTP, HTTPS, and SOCKS5 proxies are supported');
  }
  return type;
}

export function buildProxyUrl({ proxyType, host, port, username, password }) {
  const type = normalizeProxyType(proxyType);
  const numericPort = Number(port);
  const cleanHost = String(host ?? '').trim();
  if (!cleanHost) throw new Error('Proxy host is required');
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new Error('Invalid proxy port');
  }
  if (Boolean(username) !== Boolean(password)) {
    throw new Error('Proxy username and password must both be provided');
  }
  const url = new URL(`${type}://${cleanHost}:${numericPort}`);
  if (username) {
    url.username = username;
    url.password = password;
  }
  return { type, port: numericPort, url: url.toString() };
}

export function safeProxyRecord(proxy) {
  const { username_encrypted, password_encrypted, ...safe } = proxy;
  return safe;
}
