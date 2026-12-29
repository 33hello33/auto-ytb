import React, { useEffect, useState } from 'react';
import { api } from '../lib/supabase.js';

const emptyProxyForm = { name: '', proxyType: 'http', host: '', port: '', username: '', password: '', country: '' };

const oauthMessages = {
  connected: 'Google account connected. Channels returned by YouTube are now listed.',
  no_channels: 'Google authorization succeeded, but YouTube returned no channels for this identity. The Google account chooser is not a Brand Account picker; check this identity’s channel access, then reconnect.',
  denied: 'Google authorization was cancelled.',
  failed: 'Could not connect the Google account. Please try again.',
};

export default function Accounts() {
  const [accounts, setAccounts] = useState([]);
  const [proxies, setProxies] = useState([]);
  const [googleClients, setGoogleClients] = useState([]);
  const [oauthClientId, setOauthClientId] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [busyAccountId, setBusyAccountId] = useState('');
  const [syncingId, setSyncingId] = useState('');
  const [savingProxy, setSavingProxy] = useState(false);
  const [browserStatus, setBrowserStatus] = useState(null);
  const [chromiumProfiles, setChromiumProfiles] = useState([]);
  const [chromiumTarget, setChromiumTarget] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [editingProxyId, setEditingProxyId] = useState('');
  const [proxyForm, setProxyForm] = useState({ ...emptyProxyForm });

  async function load() {
    const results = await Promise.allSettled([
      api('/api/youtube/accounts'),
      api('/api/proxies'),
      api('/api/oauth/google/clients'),
      api('/api/config/status'),
      api('/api/browser/status'),
      api('/api/browser/profiles')
    ]);
    const [accountResult, proxyResult, clientResult, statusResult, engineResult, profileResult] = results;
    const clientList = clientResult.status === 'fulfilled' ? clientResult.value : [];
    setAccounts(accountResult.status === 'fulfilled' ? accountResult.value : []);
    setProxies(proxyResult.status === 'fulfilled' ? proxyResult.value : []);
    setGoogleClients(clientList);
    if (engineResult.status === 'fulfilled') setBrowserStatus(engineResult.value);
    const profileList = profileResult.status === 'fulfilled' ? profileResult.value : [];
    const proxyList = proxyResult.status === 'fulfilled' ? proxyResult.value : [];
    setChromiumProfiles(profileList);
    const googleProfiles = profileList.filter(profile => profile.kind !== 'x');
    const firstGoogleProfile = googleProfiles.find(profile => proxyList.some(proxy => proxy.id === profile.proxy_id && proxy.status === 'active'))
      || googleProfiles[0];
    setChromiumTarget(current => current || (firstGoogleProfile ? `id:${firstGoogleProfile.id}` : 'key:quick-google'));
    const configStatus = statusResult.status === 'fulfilled' ? statusResult.value : null;
    if (clientList.length && configStatus && !configStatus.googleOAuth) {
      setOauthClientId(current => current || clientList[0].id);
    }
    const failure = [accountResult, proxyResult].find(result => result.status === 'rejected');
    setError(failure ? failure.reason.message : '');
  }

  useEffect(() => {
    load();
    const oauthResult = new URLSearchParams(window.location.search).get('oauth');
    if (oauthResult && oauthMessages[oauthResult]) {
      setMessage(oauthMessages[oauthResult]);
      window.history.replaceState({}, '', `${window.location.pathname}${window.location.hash}`);
    }
  }, []);

  async function connect(account = null) {
    setError('');
    setMessage('');
    setConnecting(true);
    try {
      if (!browserStatus?.available) {
        const path = oauthClientId
          ? `/api/youtube/oauth/start?clientId=${encodeURIComponent(oauthClientId)}`
          : '/api/youtube/oauth/start';
        const { url } = await api(path);
        window.location.assign(url);
        return;
      }
      const body = { clientId: oauthClientId || null };
      const target = chromiumTarget || 'key:quick-google';
      const [kind, value] = target.split(':');
      if (kind === 'id') body.profileId = value;
      else body.profileKey = value;
      if (account) body.accountId = account.id;
      const result = await api('/api/youtube/oauth/chrome', {
        method: 'POST',
        body: JSON.stringify(body)
      });
      const syncInfo = [result.locale ? `ngôn ngữ ${result.locale}` : null, result.timezone ? `múi giờ ${result.timezone}` : null]
        .filter(Boolean)
        .join(', ');
      const selectedProfile = kind === 'id' ? chromiumProfiles.find(profile => profile.id === value) : null;
      const profileLabel = selectedProfile?.name || 'quick-google';
      setMessage(`${account
        ? `Đã mở Chrome thường bằng hồ sơ "${profileLabel}" cho kênh ${account.channel_title}`
        : `Đã mở Chrome thường bằng hồ sơ "${profileLabel}"`}${syncInfo ? ` (${syncInfo})` : ''}. Đăng nhập Google trong cửa sổ Chrome vừa mở, sau đó bấm Refresh channels.`);
    } catch (connectError) {
      setError(connectError.message);
    } finally {
      setConnecting(false);
    }
  }

  async function refresh() {
    setRefreshing(true);
    setError('');
    setMessage('');
    try {
      const { results } = await api('/api/youtube/accounts/refresh', { method: 'POST' });
      const needsReconnect = results.some(result => result.status === 'reauth_required');
      const hasErrors = results.some(result => result.status === 'error');
      setMessage(needsReconnect
        ? 'Some Google connections need authorization again.'
        : hasErrors
          ? 'Some Google connections could not be refreshed.'
          : 'YouTube channels were refreshed.');
      await load();
    } catch (refreshError) {
      setError(refreshError.message);
    } finally {
      setRefreshing(false);
    }
  }

  async function checkStatus(account) {
    setBusyAccountId(account.id);
    setError('');
    try {
      const result = await api(`/api/youtube/accounts/${encodeURIComponent(account.id)}/status`);
      setMessage(result.accessible
        ? `${account.channel_title} is connected${result.proxyStatus ? ' and its proxy is working' : ''}.`
        : `${account.channel_title} is not currently accessible. Reconnect Google if needed.`);
      await load();
    } catch (statusError) {
      setError(statusError.message);
      await load();
    } finally {
      setBusyAccountId('');
    }
  }

  async function syncStats(account) {
    setSyncingId(account.id);
    setError('');
    setMessage('');
    try {
      const result = await api(`/api/accounts/${encodeURIComponent(account.id)}/sync`, { method: 'POST' });
      setMessage(result.warning || `Loaded statistics for ${result.videos ?? 0} video(s) from ${account.channel_title}.`);
    } catch (syncError) {
      setError(syncError.message);
    } finally {
      setSyncingId('');
    }
  }

  async function saveProxy(event) {
    event.preventDefault();
    setSavingProxy(true);
    setError('');
    setMessage('');
    try {
      const payload = { ...proxyForm, port: Number(proxyForm.port) };
      if (editingProxyId) {
        if (!proxyForm.username && !proxyForm.password) {
          delete payload.username;
          delete payload.password;
        }
        await api(`/api/proxies/${encodeURIComponent(editingProxyId)}`, {
          method: 'PATCH',
          body: JSON.stringify(payload)
        });
        setEditingProxyId('');
        setMessage('Proxy updated. Use Check status to test the route with the new settings.');
      } else {
        await api('/api/proxies', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        setMessage('Proxy saved. Assign it to a channel, then use Check status to test the route.');
      }
      setProxyForm({ ...emptyProxyForm });
      await load();
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setSavingProxy(false);
    }
  }

  function editProxy(proxy) {
    setEditingProxyId(proxy.id);
    setProxyForm({
      name: proxy.name || '',
      proxyType: proxy.proxy_type || 'http',
      host: proxy.host || '',
      port: String(proxy.port || ''),
      username: '',
      password: '',
      country: proxy.country || ''
    });
    setMessage('');
    setError('');
  }

  function cancelProxyEdit() {
    setEditingProxyId('');
    setProxyForm({ ...emptyProxyForm });
    setError('');
  }

  async function assignProxy(account, proxyId) {
    setBusyAccountId(account.id);
    setError('');
    try {
      await api(`/api/youtube/accounts/${encodeURIComponent(account.id)}/proxy`, {
        method: 'POST',
        body: JSON.stringify({ proxyId: proxyId || null })
      });
      setMessage(proxyId ? `Proxy assigned to ${account.channel_title}.` : `Proxy removed from ${account.channel_title}.`);
      await load();
    } catch (assignError) {
      setError(assignError.message);
    } finally {
      setBusyAccountId('');
    }
  }

  async function deleteProxy(proxy) {
    try {
      await api(`/api/proxies/${encodeURIComponent(proxy.id)}`, { method: 'DELETE' });
      await load();
    } catch (deleteError) {
      setError(deleteError.message);
    }
  }

  async function remove(account) {
    const confirmed = window.confirm(
      `Remove ${account.channel_title || 'this channel'}? If it is the last channel on its Google connection, the app will also revoke that Google authorization.`,
    );
    if (!confirmed) return;
    setBusyAccountId(account.id);
    setError('');
    try {
      await api(`/api/youtube/accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
      setMessage(`${account.channel_title || 'Channel'} was removed.`);
      await load();
    } catch (removeError) {
      setError(removeError.message);
    } finally {
      setBusyAccountId('');
    }
  }

  return <><header><h1>YouTube accounts</h1><div className="account-actions" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
    {googleClients.length > 0 && <select
      value={oauthClientId}
      onChange={event => setOauthClientId(event.target.value)}
      title="Google OAuth client used for the next account"
      style={{ padding: '8px', border: '1px solid #d1d5db', borderRadius: 8 }}
    >
      <option value="">Default Google OAuth</option>
      {googleClients.map(client => <option key={client.id} value={client.id}>{client.name}</option>)}
    </select>}
    {browserStatus?.available && <select
      value={chromiumTarget}
      onChange={event => setChromiumTarget(event.target.value)}
      title="Chrome profile used for Add account and Reconnect"
      style={{ padding: '8px', border: '1px solid #d1d5db', borderRadius: 8 }}
    >
      {!chromiumTarget && <option value="">Chọn hồ sơ Chrome…</option>}
      <option value="key:quick-google">Chrome: quick-google (hồ sơ nhanh, không proxy)</option>
      {chromiumProfiles.filter(profile => profile.kind !== 'x').map(profile => {
        const proxy = proxies.find(item => item.id === profile.proxy_id);
        return <option key={profile.id} value={`id:${profile.id}`}>
          Chrome: {profile.name} · {proxy ? proxy.name : 'không proxy'}
        </option>;
      })}
    </select>}
    <button onClick={refresh} disabled={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh channels'}</button>
    <button onClick={() => connect()} disabled={connecting}>{connecting ? 'Đang mở Google…' : 'Add YouTube account'}</button>
  </div></header>
    {message && <p className="success-message">{message}</p>}
    {error && <p className="error">{error}</p>}
    <section className="panel">
      <h2>Channel proxies</h2>
      <p>HTTP, HTTPS, and SOCKS5 proxies are used by the backend for YouTube API calls and scheduled uploads after assignment. Google sign-in and the initial OAuth callback run directly, not through this proxy.</p>
      <form className="proxy-form" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, marginBottom: 16 }} onSubmit={saveProxy}>
        <input required placeholder="Proxy name" value={proxyForm.name} onChange={event => setProxyForm({ ...proxyForm, name: event.target.value })} />
        <select value={proxyForm.proxyType} onChange={event => setProxyForm({ ...proxyForm, proxyType: event.target.value })}>
          <option value="http">HTTP</option><option value="https">HTTPS</option><option value="socks5">SOCKS5</option>
        </select>
        <input required placeholder="Host (e.g. proxy.example.com)" value={proxyForm.host} onChange={event => setProxyForm({ ...proxyForm, host: event.target.value })} />
        <input required type="number" min="1" max="65535" placeholder="Port" value={proxyForm.port} onChange={event => setProxyForm({ ...proxyForm, port: event.target.value })} />
        <input autoComplete="off" placeholder={editingProxyId ? 'Username (để trống nếu không đổi)' : 'Username (optional)'} value={proxyForm.username} onChange={event => setProxyForm({ ...proxyForm, username: event.target.value })} />
        <input autoComplete="new-password" type="password" placeholder={editingProxyId ? 'Password (để trống nếu không đổi)' : 'Password (optional)'} value={proxyForm.password} onChange={event => setProxyForm({ ...proxyForm, password: event.target.value })} />
        <input placeholder="Country ISO code (vd VN, US)" value={proxyForm.country} onChange={event => setProxyForm({ ...proxyForm, country: event.target.value })} />
        <button disabled={savingProxy}>{savingProxy ? 'Saving…' : editingProxyId ? 'Update proxy' : 'Save proxy'}</button>
        {editingProxyId && <button type="button" className="secondary-button" disabled={savingProxy} onClick={cancelProxyEdit}>Cancel</button>}
      </form>
      {proxies.map(proxy => {
        const assignedAccount = accounts.find(account => account.proxy_id === proxy.id);
        return <div className="proxy-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '10px 0', borderTop: '1px solid #e5e7eb' }} key={proxy.id}>
          <span><strong>{proxy.name}</strong> · {proxy.proxy_type.toUpperCase()} · {proxy.host}:{proxy.port} · {proxy.country || 'no country'} · {proxy.status}</span>
          <span>{assignedAccount ? `Assigned: ${assignedAccount.channel_title}` : 'Unassigned'}</span>
          <span style={{ display: 'flex', gap: 8 }}>
            <button className="secondary-button" onClick={() => editProxy(proxy)}>Edit</button>
            {!assignedAccount && <button className="secondary-button" onClick={() => deleteProxy(proxy)}>Delete</button>}
          </span>
        </div>;
      })}
    </section>
    <section className="grid">{accounts.map(account => <article className="channel" key={account.id}>
      {account.channel_thumbnail && <img src={account.channel_thumbnail} alt="" />}
      <div className="channel-info">
        <h3>{account.channel_title}</h3>
        <p>{account.channel_id}</p>
        <span className={`status ${account.status}`}>{account.status.replaceAll('_', ' ')}</span>
        <label className="proxy-assignment" style={{ display: 'grid', gap: 6, marginTop: 10 }}>Proxy
          <select
            value={account.proxy_id || ''}
            disabled={busyAccountId === account.id}
            onChange={event => assignProxy(account, event.target.value)}
          >
            <option value="">Direct (no proxy)</option>
            {proxies.filter(proxy => !accounts.some(other => other.proxy_id === proxy.id && other.id !== account.id))
              .map(proxy => <option key={proxy.id} value={proxy.id}>{proxy.name} · {proxy.proxy_type.toUpperCase()} · {proxy.status}</option>)}
          </select>
        </label>
        <div className="channel-actions" style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          {['reauth_required', 'access_lost'].includes(account.status) && <button onClick={() => connect(account)} disabled={connecting || busyAccountId === account.id}>{connecting ? 'Đang mở Google…' : 'Reconnect'}</button>}
          <button onClick={() => checkStatus(account)} disabled={busyAccountId === account.id}>Check status</button>
          <button onClick={() => syncStats(account)} disabled={syncingId === account.id || busyAccountId === account.id}>{syncingId === account.id ? 'Syncing…' : 'Sync stats'}</button>
          <button className="secondary-button" onClick={() => remove(account)} disabled={busyAccountId === account.id}>Remove</button>
        </div>
      </div>
    </article>)}</section>
    {!accounts.length && !error && <p>No YouTube channels connected yet.</p>}
  </>;
}
