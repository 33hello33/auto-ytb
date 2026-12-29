import React, { useEffect, useState } from 'react';
import { api } from '../lib/supabase.js';

const EMPTY_ACCOUNT = {
  handle: '', email: '', displayName: '', password: '', emailPassword: '', proxyId: '', notes: ''
};

export default function XAccounts() {
  const [accounts, setAccounts] = useState([]);
  const [proxies, setProxies] = useState([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [form, setForm] = useState(EMPTY_ACCOUNT);
  const [editingProxyId, setEditingProxyId] = useState('');
  const [proxyForm, setProxyForm] = useState({
    name: '', proxyType: 'socks5', host: '', port: '', username: '', password: '', country: ''
  });

  async function load() {
    const results = await Promise.allSettled([
      api('/api/x/accounts'),
      api('/api/proxies')
    ]);
    const [nextAccounts, nextProxies] = results;
    setAccounts(nextAccounts.status === 'fulfilled' ? nextAccounts.value : []);
    setProxies(nextProxies.status === 'fulfilled' ? nextProxies.value : []);
    const failure = results.find(result => result.status === 'rejected');
    setLoadError(failure ? failure.reason.message : '');
  }

  useEffect(() => {
    load().catch(loadFailure => setLoadError(loadFailure.message));
    const params = new URLSearchParams(window.location.search);
    const result = params.get('xoauth');
    if (result) {
      if (result === 'connected') {
        setMessage(`Đã kết nối X API cho ${params.get('handle') ? `@${params.get('handle')}` : 'tài khoản X'}.`);
      } else if (result === 'denied') {
        setError('Bạn đã huỷ cấp quyền cho X.');
      } else {
        setError(`Kết nối X API thất bại: ${params.get('reason') || 'không rõ lỗi'}`);
      }
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []);

  async function connectApi(account) {
    setBusy(account?.id || 'connect');
    setError('');
    setMessage('');
    try {
      const query = account ? `?accountId=${encodeURIComponent(account.id)}` : '';
      const { url } = await api(`/api/x/oauth/start${query}`);
      window.location.assign(url);
    } catch (connectError) {
      setError(connectError.message);
      setBusy('');
    }
  }

  async function disconnectApi(account) {
    if (!window.confirm(`Ngắt X API của @${account.handle}? Các bài đăng hẹn giờ sẽ không chạy cho tới khi kết nối lại.`)) return;
    setBusy(account.id);
    setError('');
    setMessage('');
    try {
      await api(`/api/x/accounts/${encodeURIComponent(account.id)}/disconnect`, { method: 'POST' });
      setMessage(`Đã ngắt X API của @${account.handle}.`);
      await load();
    } catch (disconnectError) {
      setError(disconnectError.message);
    } finally {
      setBusy('');
    }
  }

  async function createAccount(event) {
    event.preventDefault();
    setBusy('create');
    setError('');
    setMessage('');
    try {
      await api('/api/x/accounts', {
        method: 'POST',
        body: JSON.stringify({ ...form, proxyId: form.proxyId || null })
      });
      setForm(EMPTY_ACCOUNT);
      setMessage('Đã thêm tài khoản X. Bấm Connect API để cấp quyền đăng bài.');
      await load();
    } catch (createError) {
      setError(createError.message);
    } finally {
      setBusy('');
    }
  }

  async function createProxy(event) {
    event.preventDefault();
    setBusy('proxy');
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
        setMessage('Đã cập nhật proxy.');
      } else {
        await api('/api/proxies', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        setMessage('Đã lưu proxy. Gán proxy cho tài khoản X; các request X API sẽ đi qua proxy này.');
      }
      setProxyForm({ name: '', proxyType: 'socks5', host: '', port: '', username: '', password: '', country: '' });
      await load();
    } catch (proxyError) {
      setError(proxyError.message);
    } finally {
      setBusy('');
    }
  }

  function editProxy(proxy) {
    setEditingProxyId(proxy.id);
    setProxyForm({
      name: proxy.name || '',
      proxyType: proxy.proxy_type || 'socks5',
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
    setProxyForm({ name: '', proxyType: 'socks5', host: '', port: '', username: '', password: '', country: '' });
    setError('');
  }

  async function assignProxy(account, proxyId) {
    setBusy(account.id);
    setError('');
    try {
      await api(`/api/x/accounts/${encodeURIComponent(account.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ proxyId: proxyId || null })
      });
      setMessage(proxyId ? `Đã gán proxy cho @${account.handle}.` : `Đã bỏ proxy của @${account.handle}.`);
      await load();
    } catch (assignError) {
      setError(assignError.message);
    } finally {
      setBusy('');
    }
  }

  async function removeAccount(account) {
    if (!window.confirm(`Xóa tài khoản @${account.handle} khỏi danh sách?`)) return;
    setBusy(account.id);
    setError('');
    try {
      await api(`/api/x/accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
      setMessage(`Đã xóa @${account.handle}.`);
      await load();
    } catch (deleteError) {
      setError(deleteError.message);
    } finally {
      setBusy('');
    }
  }

  return <>
    <header>
      <h1>Tài khoản X (Twitter)</h1>
      <div style={{ display: 'flex', gap: 8 }}>
        <button disabled={busy === 'connect'} onClick={() => connectApi(null)}>
          {busy === 'connect' ? 'Đang chuyển…' : 'Connect X API'}
        </button>
        <button className="secondary-button" onClick={load}>Làm mới</button>
      </div>
    </header>
    {loadError && <p className="error-message">{loadError}</p>}
    {message && <p className="success-message">{message}</p>}
    {error && <p className="error-message">{error}</p>}

    <section className="panel">
      <h2>Cách hoạt động</h2>
      <p>
        Upload tasks đăng bài bằng <strong>X API v2</strong> với token OAuth 2.0 của từng tài khoản, không mở Chrome.
        Tab Chrome chỉ dùng để đăng ký/đăng nhập Gmail hoặc Google thủ công.
      </p>
      <p>
        Cần cấu hình <code>X_CLIENT_ID</code>, <code>X_CLIENT_SECRET</code>, <code>X_REDIRECT_URI</code> ở
        <code> Settings</code>, rồi bấm <strong>Connect X API</strong> cho từng tài khoản.
        Proxy gán cho tài khoản được dùng cho các request X API khi đăng bài (kể cả SOCKS5).
      </p>
    </section>

    <section className="panel">
      <h2>Proxy SOCKS5</h2>
      <p>Proxy được dùng cho các request X API khi đăng bài. Chỉ HTTP, HTTPS và SOCKS5 được hỗ trợ.</p>
      <form className="proxy-form" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, marginBottom: 16 }} onSubmit={createProxy}>
        <input required placeholder="Tên proxy" value={proxyForm.name} onChange={event => setProxyForm({ ...proxyForm, name: event.target.value })} />
        <select value={proxyForm.proxyType} onChange={event => setProxyForm({ ...proxyForm, proxyType: event.target.value })}>
          <option value="socks5">SOCKS5</option>
          <option value="http">HTTP</option>
          <option value="https">HTTPS</option>
        </select>
        <input required placeholder="Host (vd: 1.2.3.4)" value={proxyForm.host} onChange={event => setProxyForm({ ...proxyForm, host: event.target.value })} />
        <input required type="number" min="1" max="65535" placeholder="Port" value={proxyForm.port} onChange={event => setProxyForm({ ...proxyForm, port: event.target.value })} />
        <input autoComplete="off" placeholder={editingProxyId ? 'Username (để trống nếu không đổi)' : 'Username (tùy chọn)'} value={proxyForm.username} onChange={event => setProxyForm({ ...proxyForm, username: event.target.value })} />
        <input autoComplete="new-password" type="password" placeholder={editingProxyId ? 'Password (để trống nếu không đổi)' : 'Password (tùy chọn)'} value={proxyForm.password} onChange={event => setProxyForm({ ...proxyForm, password: event.target.value })} />
        <input placeholder="Country ISO code (vd VN, US)" value={proxyForm.country} onChange={event => setProxyForm({ ...proxyForm, country: event.target.value })} />
        <button disabled={busy === 'proxy'}>{busy === 'proxy' ? 'Đang lưu…' : editingProxyId ? 'Cập nhật proxy' : 'Lưu proxy'}</button>
        {editingProxyId && <button type="button" className="secondary-button" disabled={busy === 'proxy'} onClick={cancelProxyEdit}>Hủy</button>}
      </form>
      <div className="proxy-row" style={{ display: 'grid', gap: 6 }}>
        {proxies.map(proxy => (
          <span key={proxy.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span><strong>{proxy.name}</strong> · {proxy.proxy_type.toUpperCase()} · {proxy.host}:{proxy.port} · {proxy.country || 'no country'} · {proxy.status}</span>
            <button type="button" className="secondary-button" onClick={() => editProxy(proxy)}>Sửa</button>
          </span>
        ))}
        {!proxies.length && <span>Chưa có proxy nào.</span>}
      </div>
    </section>

    <section className="panel">
      <h2>Thêm tài khoản X (tùy chọn)</h2>
      <p>
        Dùng mục này để lưu Gmail/mật khẩu/ghi chú trước. Khi bấm <strong>Connect API</strong>, username sẽ được
        cập nhật theo tài khoản X mà bạn đăng nhập (kể cả khi chưa tạo dòng nào ở đây).
      </p>
      <form className="proxy-form" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }} onSubmit={createAccount}>
        <input required placeholder="Username X (không cần @)" value={form.handle} onChange={event => setForm({ ...form, handle: event.target.value })} />
        <input type="email" placeholder="Email đăng ký (tùy chọn)" value={form.email} onChange={event => setForm({ ...form, email: event.target.value })} />
        <input placeholder="Tên hiển thị (tùy chọn)" value={form.displayName} onChange={event => setForm({ ...form, displayName: event.target.value })} />
        <input autoComplete="new-password" type="password" placeholder="Mật khẩu X (tùy chọn)" value={form.password} onChange={event => setForm({ ...form, password: event.target.value })} />
        <input autoComplete="new-password" type="password" placeholder="Mật khẩu email (tùy chọn)" value={form.emailPassword} onChange={event => setForm({ ...form, emailPassword: event.target.value })} />
        <select value={form.proxyId} onChange={event => setForm({ ...form, proxyId: event.target.value })}>
          <option value="">Không proxy</option>
          {proxies.map(proxy => <option key={proxy.id} value={proxy.id}>{proxy.name} · {proxy.proxy_type.toUpperCase()}</option>)}
        </select>
        <input placeholder="Ghi chú (tùy chọn)" value={form.notes} onChange={event => setForm({ ...form, notes: event.target.value })} />
        <button disabled={busy === 'create'}>{busy === 'create' ? 'Đang thêm…' : 'Thêm tài khoản'}</button>
      </form>
    </section>

    <section className="grid">
      {accounts.map(account => {
        const proxy = proxies.find(item => item.id === account.proxy_id);
        return <article className="channel" key={account.id}>
          <div className="channel-info">
            <h3>@{account.handle}</h3>
            <p>{account.email || 'Chưa có email'}{account.display_name ? ` · ${account.display_name}` : ''}</p>
            <p>
              <span className={`status-pill ${account.connected ? 'ok' : 'missing'}`}>
                {account.connected ? 'X API connected' : 'X API not connected'}
              </span>
              {' '}
              <span className={`status ${account.status}`}>{account.status}</span>
            </p>
            <p className="proxy-assignment">
              Proxy: {proxy ? `${proxy.name} · ${proxy.proxy_type.toUpperCase()} ${proxy.host}:${proxy.port}` : 'Không'}
              {account.hasPassword ? ' · đã lưu mật khẩu' : ''}
            </p>
            <label className="proxy-assignment" style={{ display: 'grid', gap: 6, marginTop: 10 }}>Gán proxy
              <select
                value={account.proxy_id || ''}
                disabled={busy === account.id}
                onChange={event => assignProxy(account, event.target.value)}
              >
                <option value="">Không proxy</option>
                {proxies.map(item => <option key={item.id} value={item.id}>{item.name} · {item.proxy_type.toUpperCase()} · {item.host}:{item.port}</option>)}
              </select>
            </label>
            <div className="channel-actions" style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              <button disabled={busy === account.id} onClick={() => connectApi(account)}>
                {account.connected ? 'Reconnect API' : 'Connect API'}
              </button>
              {account.connected && <button className="secondary-button" disabled={busy === account.id} onClick={() => disconnectApi(account)}>Disconnect</button>}
              <button className="secondary-button" disabled={busy === account.id} onClick={() => removeAccount(account)}>Xóa</button>
            </div>
          </div>
        </article>;
      })}
    </section>
    {!accounts.length && !loadError && <p>Chưa có tài khoản X nào.</p>}
  </>;
}
