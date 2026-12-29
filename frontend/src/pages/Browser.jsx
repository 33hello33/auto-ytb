import React, { useEffect, useState } from 'react';
import { api } from '../lib/supabase.js';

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
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [form, setForm] = useState({ name: '', kind: 'google', startUrl: '', proxyId: '', notes: '' });

  async function load() {
    const results = await Promise.allSettled([
      api('/api/browser/status'),
      api('/api/browser/profiles'),
      api('/api/proxies')
    ]);
    const [engine, nextProfiles, nextProxies] = results;
    if (engine.status === 'fulfilled') setStatus(engine.value);
    setProfiles(nextProfiles.status === 'fulfilled' ? nextProfiles.value : []);
    setProxies(nextProxies.status === 'fulfilled' ? nextProxies.value : []);
    const failure = results.find(result => result.status === 'rejected');
    setError(failure ? failure.reason.message : '');
  }

  useEffect(() => {
    load().catch(() => {});
  }, []);

  async function openProfile(profile) {
    setBusy(profile.id);
    setError('');
    setMessage('');
    try {
      const result = await api('/api/browser/plain', {
        method: 'POST',
        body: JSON.stringify({ profileId: profile.id })
      });
      const proxy = proxies.find(item => item.id === profile.proxy_id);
      const syncInfo = [result.locale ? `ngôn ngữ ${result.locale}` : null, result.timezone ? `múi giờ ${result.timezone}` : null]
        .filter(Boolean)
        .join(', ');
      setMessage(`Đã mở Chrome thường cho ${profile.name}${proxy ? ` qua proxy ${proxy.name}` : ' (không proxy)'}${syncInfo ? ` (${syncInfo})` : ''}.`);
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
      const result = await api('/api/browser/plain', {
        method: 'POST',
        body: JSON.stringify({ profileId: profile.id })
      });
      await load();
      const syncInfo = [result.locale ? `ngôn ngữ ${result.locale}` : null, result.timezone ? `múi giờ ${result.timezone}` : null]
        .filter(Boolean)
        .join(', ');
      setMessage(`Đã tạo hồ sơ ${profile.name} và mở Chrome${syncInfo ? ` (${syncInfo})` : ''}.`);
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
      const result = await api('/api/browser/plain', {
        method: 'POST',
        body: JSON.stringify({
          profileKey: `quick-${form.kind}`,
          kind: form.kind,
          startUrl,
          proxyId: form.proxyId || null
        })
      });
      const syncInfo = [result.locale ? `ngôn ngữ ${result.locale}` : null, result.timezone ? `múi giờ ${result.timezone}` : null]
        .filter(Boolean)
        .join(', ');
      setMessage(`Đã mở Chrome thường bằng hồ sơ nhanh${syncInfo ? ` (${syncInfo})` : ''}.`);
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
    if (!window.confirm(`Xóa hồ sơ ${profile.name}? Phiên đăng nhập đã lưu trong Chrome sẽ bị xóa.`)) return;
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

  return <>
    <header>
      <h1>Chrome</h1>
      <button onClick={load}>Làm mới</button>
    </header>
    {message && <p className="success-message">{message}</p>}
    {error && <p className="error">{error}</p>}

    {status && !status.available && (
      <section className="connection-banner connection-error">
        <div>
          <strong>Không tìm thấy Chrome</strong>
          <p>Cài Google Chrome hoặc đặt CHROME_PATH trong backend/.env trỏ tới chrome.exe, rồi khởi động lại backend.</p>
        </div>
      </section>
    )}

    <section className="panel">
      <h2>Tạo hồ sơ Chrome</h2>
      <p>Mỗi hồ sơ giữ cookie và phiên đăng nhập riêng trong thư mục trình duyệt. Dùng proxy SOCKS5 để đăng nhập Google hoặc tạo Gmail, sau đó có thể mở tiếp TikTok, X, Facebook trong cùng hồ sơ.</p>
      <p className="browser-hint">Hồ sơ được mở bằng <strong>Chrome thường</strong> (cửa sổ trực tiếp, không qua Chromium/live view) với proxy đã gán, đồng thời tự đồng bộ ngôn ngữ và múi giờ theo quốc gia của proxy.</p>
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
      </form>
      {!proxies.length && <p className="browser-hint">Chưa có proxy. Tạo proxy SOCKS5 ở tab YouTube accounts trước để tránh dùng IP thật.</p>}
    </section>

    <section className="panel">
      <h2>Hồ sơ đã lưu</h2>
      <div className="list">
        {profiles.map(profile => {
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
              <button disabled={busy === profile.id} onClick={() => openProfile(profile)}>
                {busy === profile.id ? 'Đang mở…' : 'Mở Chrome'}
              </button>
              <button className="secondary-button" disabled={busy === profile.id} onClick={() => removeProfile(profile)}>Xóa</button>
            </div>
          </article>;
        })}
      </div>
      {!profiles.length && !error && <p>Chưa có hồ sơ Chrome nào.</p>}
    </section>
  </>;
}
