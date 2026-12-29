import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/supabase.js';

const KIND_LABELS = { youtube: 'YouTube', x: 'X' };

function rowKey(row) {
  return `${row.kind}:${row.id}`;
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('vi-VN');
}

export default function AccountsTable() {
  const [rows, setRows] = useState([]);
  const [drafts, setDrafts] = useState({});
  const [savedDrafts, setSavedDrafts] = useState({});
  const [kindFilter, setKindFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [chromium, setChromium] = useState(null);

  async function load() {
    const results = await Promise.allSettled([
      api('/api/accounts/overview'),
      api('/api/browser/status')
    ]);
    const [overview, status] = results;
    if (overview.status === 'fulfilled') {
      setRows(overview.value);
      const nextDrafts = {};
      for (const row of overview.value) {
        nextDrafts[rowKey(row)] = { email: row.email || '', phone: row.phone || '' };
      }
      setDrafts(nextDrafts);
      setSavedDrafts(nextDrafts);
      setError('');
    } else {
      setError(overview.reason.message);
    }
    if (status.status === 'fulfilled') setChromium(status.value);
  }

  useEffect(() => { load(); }, []);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rows.filter(row => {
      if (kindFilter !== 'all' && row.kind !== kindFilter) return false;
      if (!term) return true;
      return `${row.name} ${row.handle} ${row.email} ${row.phone}`.toLowerCase().includes(term);
    });
  }, [rows, kindFilter, search]);

  function updateDraft(row, field, value) {
    const key = rowKey(row);
    setDrafts(current => ({ ...current, [key]: { ...current[key], [field]: value } }));
  }

  async function saveField(row, field) {
    const key = rowKey(row);
    const draft = drafts[key];
    const value = (draft?.[field] ?? '').trim();
    if (!draft || value === (savedDrafts[key]?.[field] ?? '')) return;
    setBusy(key);
    setError('');
    try {
      await api(`/api/accounts/overview/${row.kind}/${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ [field]: value })
      });
      setRows(current => current.map(item => (rowKey(item) === key ? { ...item, [field]: value } : item)));
      setDrafts(current => ({ ...current, [key]: { ...current[key], [field]: value } }));
      setSavedDrafts(current => ({ ...current, [key]: { ...current[key], [field]: value } }));
      setMessage(`Đã lưu ${field} cho ${row.name}.`);
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setBusy('');
    }
  }

  async function toggleDead(row, dead) {
    const key = rowKey(row);
    setBusy(key);
    setError('');
    try {
      await api(`/api/accounts/overview/${row.kind}/${encodeURIComponent(row.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ dead })
      });
      setRows(current => current.map(item => (rowKey(item) === key ? { ...item, dead } : item)));
      setMessage(`${row.name} đã được đánh dấu ${dead ? 'die' : 'còn sống'}.`);
    } catch (deadError) {
      setError(deadError.message);
    } finally {
      setBusy('');
    }
  }

  async function openChrome(row) {
    const key = rowKey(row);
    setBusy(key);
    setError('');
    setMessage('');
    try {
      const result = await api(`/api/accounts/overview/${row.kind}/${encodeURIComponent(row.id)}/open`, { method: 'POST' });
      const syncInfo = [result.locale ? `ngôn ngữ ${result.locale}` : null, result.timezone ? `múi giờ ${result.timezone}` : null]
        .filter(Boolean)
        .join(', ');
      setMessage(`Đã mở Chrome thường cho ${row.name}${row.proxyId ? ' qua proxy đã gán' : ' (không proxy)'}${syncInfo ? ` (${syncInfo})` : ''}.`);
    } catch (openError) {
      setError(openError.message);
    } finally {
      setBusy('');
    }
  }

  return <>
    <header>
      <h1>Bảng tài khoản</h1>
      <button className="secondary-button" onClick={load}>Làm mới</button>
    </header>
    {message && <p className="success-message">{message}</p>}
    {error && <p className="error-message">{error}</p>}
    {chromium && !chromium.available && (
      <p className="error-message">Không tìm thấy Chrome. Cài Chrome hoặc đặt CHROME_PATH trong backend/.env.</p>
    )}

    <section className="panel">
      <div className="account-table-toolbar">
        <select value={kindFilter} onChange={event => setKindFilter(event.target.value)}>
          <option value="all">Tất cả nền tảng</option>
          <option value="youtube">YouTube</option>
          <option value="x">X (Twitter)</option>
        </select>
        <input
          type="search"
          placeholder="Tìm theo nick, email, số điện thoại…"
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
        <span className="status">{filtered.length} tài khoản</span>
      </div>

      {!filtered.length && <p>Chưa có tài khoản nào. Thêm kênh YouTube ở tab Ytb Accounts hoặc tài khoản X ở tab X accounts.</p>}
      {filtered.length > 0 && <div className="account-table-wrap">
        <table className="account-table">
          <thead>
            <tr>
              <th>Nền tảng</th>
              <th>Nick</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Die</th>
              <th>Ngày add</th>
              <th>Bài đã đăng</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {filtered.map(row => {
              const key = rowKey(row);
              const draft = drafts[key] || { email: '', phone: '' };
              const isBusy = busy === key;
              return <tr key={key} className={row.dead ? 'dead' : ''}>
                <td><span className={`account-kind ${row.kind}`}>{KIND_LABELS[row.kind] || row.kind}</span></td>
                <td>
                  <div className="account-name">
                    {row.thumbnail && <img src={row.thumbnail} alt="" />}
                    <div>
                      <strong>{row.name}</strong>
                      <small>{row.handle} · {row.status}</small>
                    </div>
                  </div>
                </td>
                <td>
                  <input
                    type="text"
                    placeholder="email"
                    value={draft.email}
                    disabled={isBusy}
                    onChange={event => updateDraft(row, 'email', event.target.value)}
                    onBlur={() => saveField(row, 'email')}
                    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
                  />
                </td>
                <td>
                  <input
                    type="tel"
                    placeholder="số điện thoại"
                    value={draft.phone}
                    disabled={isBusy}
                    onChange={event => updateDraft(row, 'phone', event.target.value)}
                    onBlur={() => saveField(row, 'phone')}
                    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
                  />
                </td>
                <td>
                  <label className="die-toggle">
                    <input
                      type="checkbox"
                      checked={row.dead}
                      disabled={isBusy}
                      onChange={event => toggleDead(row, event.target.checked)}
                    />
                    <span>{row.dead ? 'Die' : 'Sống'}</span>
                  </label>
                </td>
                <td>{formatDate(row.createdAt)}</td>
                <td>{row.posts}</td>
                <td>
                  <button disabled={isBusy} onClick={() => openChrome(row)}>
                    {isBusy ? 'Đang mở…' : 'Mở Chrome'}
                  </button>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>}
    </section>
  </>;
}
