import React, { useEffect, useState } from 'react';
import { api } from '../lib/supabase.js';
import BrowserViewer from '../components/BrowserViewer.jsx';

const KIND_LABELS = {
  google: 'Google / Gmail',
  x: 'X (Twitter)',
  generic: 'Website chung'
};

const DEFAULT_URLS = {
  google: 'https://accounts.google.com/',
  x: 'https://x.com/i/flow/login',
  generic: 'https://www.google.com/'
};

export default function Browser() {
  const [status, setStatus] = useState(null);
  const [profiles, setProfiles] = useState([]);
  const [proxies, setProxies] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [active, setActive] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [form, setForm] = useState({ name: '', kind: 'google', startUrl: '', proxyId: '', notes: '' });

  async function load() {
    const results = await Promise.allSettled([
      api('/api/browser/status'),
      api('/api/browser/profiles'),
      api('/api/proxies'),
      api('/api/browser/sessions')
    ]);
    const [engine, nextProfiles, nextProxies, nextSessions] = results;
    if (engine.status === 'fulfilled') setStatus(engine.value);
    setProfiles(nextProfiles.status === 'fulfilled' ? nextProfiles.value : []);
    setProxies(nextProxies.status === 'fulfilled' ? nextProxies.value : []);
    setSessions(nextSessions.status === 'fulfilled' ? nextSessions.value : []);
    const failure = results.find(result => result.status === 'rejected');
    setError(failure ? failure.reason.message : '');
  }

  useEffect(() => {
    const sessionId = new URLSearchParams(window.location.search).get('session');
    load().then(async () => {
      if (!sessionId) return;
      const running = await api('/api/browser/sessions').catch(() => []);
      const match = running.find(session => session.id === sessionId);
      if (match) {
        setActive(match);
        window.history.replaceState({}, '', window.location.pathname);
      }
    }).catch(() => {});
  }, []);

  async function openProfile(profile, options = {}) {
    setBusy(profile.id);
    setError('');
    setMessage('');
    try {
      const session = await api('/api/browser/sessions', {
        method: 'POST',
        body: JSON.stringify({
          profileKey: profile.profile_key,
          kind: profile.kind,
          startUrl: profile.start_url || DEFAULT_URLS[profile.kind] || DEFAULT_URLS.generic,
          proxyId: profile.proxy_id || null
        })
      });
      setActive(session);
      if (!options.silent) setMessage(`Đã mở Chromium cho ${profile.name}.`);
      await load();
    } catch (openError) {
      setError(openError.message);
    } finally {
      setBusy('');
    }
  }

  async function createProfile(event) {
    event.preventDefault();
    setBusy('create');
    setError('');
    setMessage('');
    try {
      const profile = await api('/api/browser/profiles', {
        method: 'POST',
        body: JSON.stringify({
          name: form.name,
          kind: form.kind,
          startUrl: form.startUrl || DEFAULT_URLS[form.kind],
          proxyId: form.proxyId || null,
          notes: form.notes
        })
      });
      setForm({ name: '', kind: 'google', startUrl: '', proxyId: '', notes: '' });
      await load();
      await openProfile(profile, { silent: true });
      setMessage(`Đã tạo hồ sơ ${profile.name} và mở Chromium.`);
    } catch (createError) {
      setError(createError.message);
    } finally {
      setBusy('');
    }
  }

  async function quickOpen() {
    setBusy('quick');
    setError('');
    setMessage('');
    try {
      const startUrl = form.startUrl || DEFAULT_URLS[form.kind];
      const session = await api('/api/browser/sessions', {
        method: 'POST',
        body: JSON.stringify({
          profileKey: `quick-${form.kind}`,
          kind: form.kind,
          startUrl,
          proxyId: form.proxyId || null
        })
      });
      setActive(session);
      setMessage('Đã mở Chromium bằng hồ sơ nhanh.');
      await load();
    } catch (openError) {
      setError(openError.message);
    } finally {
      setBusy('');
    }
  }

  async function openPlainProfile(profile) {
    setBusy(`plain-${profile.id}`);
    setError('');
    setMessage('');
    try {
      await api('/api/browser/plain', {
        method: 'POST',
        body: JSON.stringify({ profileId: profile.id })
      });
      setMessage(`Đã mở ${profile.name} bằng Chrome thường (không live view). Thao tác trực tiếp trên cửa sổ Chrome; cookie vẫn lưu vào cùng hồ sơ.`);
    } catch (openError) {
      setError(openError.message);
    } finally {
      setBusy('');
    }
  }

  async function quickPlainOpen() {
    setBusy('plain-quick');
    setError('');
    setMessage('');
    try {
      await api('/api/browser/plain', {
        method: 'POST',
        body: JSON.stringify({
          profileKey: `quick-${form.kind}`,
          kind: form.kind,
          startUrl: form.startUrl || DEFAULT_URLS[form.kind],
          proxyId: form.proxyId || null
        })
      });
      setMessage('Đã mở Chrome thường với hồ sơ nhanh (không live view).');
    } catch (openError) {
      setError(openError.message);
    } finally {
      setBusy('');
    }
  }

  async function assignProfileProxy(profile, proxyId) {
    setBusy(profile.id);
    setError('');
    try {
      await api(`/api/browser/profiles/${encodeURIComponent(profile.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ proxyId: proxyId || null })
      });
      setMessage(proxyId ? `Đã đổi proxy cho ${profile.name}. Khởi động lại để áp dụng.` : `Đã bỏ proxy của ${profile.name}.`);
      await load();
    } catch (assignError) {
      setError(assignError.message);
    } finally {
      setBusy('');
    }
  }

  async function removeProfile(profile) {
    if (!window.confirm(`Xóa hồ sơ ${profile.name}? Phiên đăng nhập đã lưu trong Chromium sẽ bị xóa.`)) return;
    setBusy(profile.id);
    setError('');
    try {
      await api(`/api/browser/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' });
      setMessage(`Đã xóa hồ sơ ${profile.name}.`);
      await load();
    } catch (deleteError) {
      setError(deleteError.message);
    } finally {
      setBusy('');
    }
  }

  async function stopSession(session) {
    setBusy(session.id);
    try {
      await api(`/api/browser/sessions/${encodeURIComponent(session.id)}/stop`, { method: 'POST' });
    } catch (stopError) {
      setError(stopError.message);
    } finally {
      setBusy('');
      if (active?.id === session.id) setActive(null);
      await load();
    }
  }

  return <>
    <header>
      <h1>Chromium trực tiếp</h1>
      <button onClick={load}>Làm mới</button>
    </header>
    {message && <p className="success-message">{message}</p>}
    {error && <p className="error">{error}</p>}

    {status && !status.available && (
      <section className="connection-banner connection-error">
        <div>
          <strong>Không tìm thấy Chrome/Chromium</strong>
          <p>Cài Google Chrome hoặc đặt CHROME_PATH trong backend/.env trỏ tới chrome.exe, rồi khởi động lại backend.</p>
        </div>
      </section>
    )}

    {active && <section className="panel browser-panel">
      <div className="browser-panel-head">
        <h2>Đang mở: {active.profileKey}</h2>
        <span className="status">Proxy: {proxies.find(proxy => proxy.id === active.proxyId)?.name || 'Trực tiếp (không proxy)'}</span>
      </div>
      <BrowserViewer session={active} onClose={() => { setActive(null); load(); }} />
    </section>}

    <section className="panel">
      <h2>Tạo hồ sơ Chromium</h2>
      <p>Mỗi hồ sơ giữ cookie và phiên đăng nhập riêng trong thư mục trình duyệt. Dùng proxy SOCKS5 để đăng nhập Google hoặc tạo Gmail, sau đó có thể mở tiếp TikTok, X, Facebook trong cùng hồ sơ.</p>
      <p className="browser-hint">Dùng <strong>Chrome thường</strong> khi cần đăng ký/đăng nhập thủ công (như tạo tài khoản X): cửa sổ Chrome mở trực tiếp không qua remote-debugging/live view nên không bị gắn cờ automation. Đóng cửa sổ Chrome thường trước khi mở lại hồ sơ đó ở chế độ live view.</p>
      <form className="form proxy-form" onSubmit={createProfile}>
        <input
          required
          placeholder="Tên hồ sơ (vd: Gmail US 01)"
          value={form.name}
          onChange={event => setForm({ ...form, name: event.target.value })}
        />
        <select value={form.kind} onChange={event => setForm({ ...form, kind: event.target.value, startUrl: '' })}>
          {Object.entries(KIND_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <select value={form.proxyId} onChange={event => setForm({ ...form, proxyId: event.target.value })}>
          <option value="">Trực tiếp (không proxy)</option>
          {proxies.map(proxy => (
            <option key={proxy.id} value={proxy.id}>
              {proxy.name} · {proxy.proxy_type.toUpperCase()} · {proxy.host}:{proxy.port}
            </option>
          ))}
        </select>
        <input
          placeholder={`URL bắt đầu (mặc định: ${DEFAULT_URLS[form.kind]})`}
          value={form.startUrl}
          onChange={event => setForm({ ...form, startUrl: event.target.value })}
        />
        <input
          placeholder="Ghi chú (tùy chọn)"
          value={form.notes}
          onChange={event => setForm({ ...form, notes: event.target.value })}
        />
        <button disabled={busy === 'create'}>{busy === 'create' ? 'Đang tạo…' : 'Tạo và mở'}</button>
        <button type="button" className="secondary-button" disabled={busy === 'quick'} onClick={quickOpen}>
          {busy === 'quick' ? 'Đang mở…' : 'Mở nhanh (không lưu hồ sơ)'}
        </button>
        <button type="button" className="secondary-button" disabled={busy === 'plain-quick'} onClick={quickPlainOpen}>
          {busy === 'plain-quick' ? 'Đang mở…' : 'Mở Chrome thường (không live view)'}
        </button>
      </form>
      {!proxies.length && <p className="browser-hint">Chưa có proxy. Tạo proxy SOCKS5 ở tab YouTube accounts trước để tránh dùng IP thật.</p>}
    </section>

    {sessions.length > 0 && <section className="panel">
      <h2>Đang chạy</h2>
      <div className="list">
        {sessions.map(session => (
          <article key={session.id}>
            <div className="channel-info">
              <strong>{session.profileKey}</strong>
              <small>{KIND_LABELS[session.kind] || session.kind} · {session.url}</small>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={() => setActive(session)}>Xem</button>
              <button className="secondary-button" disabled={busy === session.id} onClick={() => stopSession(session)}>Dừng</button>
            </div>
          </article>
        ))}
      </div>
    </section>}

    <section className="panel">
      <h2>Hồ sơ đã lưu</h2>
      <div className="list">
        {profiles.map(profile => {
          const running = sessions.find(session => session.profileKey === profile.profileKey);
          const proxy = proxies.find(item => item.id === profile.proxy_id);
          return <article key={profile.id}>
            <div className="channel-info">
              <strong>{profile.name}</strong>
              <small>
                {KIND_LABELS[profile.kind] || profile.kind} · {proxy ? `${proxy.name} (${proxy.proxy_type.toUpperCase()} ${proxy.host}:${proxy.port})` : 'Không proxy'}
                {profile.notes ? ` · ${profile.notes}` : ''}
              </small>
              <label className="proxy-assignment" style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                <select
                  value={profile.proxy_id || ''}
                  disabled={busy === profile.id}
                  onChange={event => assignProfileProxy(profile, event.target.value)}
                >
                  <option value="">Không proxy</option>
                  {proxies.map(item => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.proxy_type.toUpperCase()} · {item.host}:{item.port}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button disabled={busy === profile.id} onClick={() => (running ? setActive(running) : openProfile(profile))}>
                {running ? 'Xem' : 'Mở'}
              </button>
              <button className="secondary-button" disabled={busy === `plain-${profile.id}`} onClick={() => openPlainProfile(profile)}>
                {busy === `plain-${profile.id}` ? 'Đang mở…' : 'Chrome thường'}
              </button>
              <button className="secondary-button" disabled={busy === profile.id} onClick={() => removeProfile(profile)}>Xóa</button>
            </div>
          </article>;
        })}
      </div>
      {!profiles.length && !error && <p>Chưa có hồ sơ Chromium nào.</p>}
    </section>
  </>;
}
