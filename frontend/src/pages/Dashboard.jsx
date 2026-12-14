import React, { useEffect, useState } from 'react';
import { Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Link } from 'react-router-dom';
import { api } from '../lib/supabase.js';
import VideoStats from '../components/VideoStats.jsx';

export default function Dashboard() {
  const [data, setData] = useState({ accounts: [], videos: [], tasks: [], stats: [] });
  const [error, setError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');
  const [syncError, setSyncError] = useState('');
  const [syncResults, setSyncResults] = useState([]);

  async function load() {
    const [accounts, videos, tasks, stats] = await Promise.all([
      api('/api/accounts'),
      api('/api/videos'),
      api('/api/tasks'),
      api('/api/stats')
    ]);
    setData({ accounts, videos, tasks, stats });
  }

  useEffect(() => {
    load().catch(loadError => setError(loadError.message || 'Could not load dashboard data.'));
  }, []);

  async function syncAll() {
    setSyncing(true);
    setSyncMessage('');
    setSyncError('');
    setSyncResults([]);
    try {
      const result = await api('/api/accounts/sync-all', { method: 'POST' });
      const results = result.results || [];
      setSyncResults(results);
      const warnings = results.filter(item => item.warning);
      const failed = results.filter(item => !item.synced);
      const parts = [`Đã sync ${result.synced}/${results.length} kênh`];
      if (failed.length) parts.push(`${failed.length} kênh lỗi`);
      if (warnings.length) parts.push(`${warnings.length} kênh thiếu quyền bình luận — reconnect ở tab Ytb Accounts`);
      setSyncMessage(`${parts.join(' · ')}.`);
      await load();
    } catch (syncFailure) {
      setSyncError(syncFailure.message || 'Sync tất cả kênh thất bại.');
    } finally {
      setSyncing(false);
    }
  }

  const chart = data.tasks.slice(0, 10).reverse().map((task, index) => ({ index: index + 1, retries: task.retry_count || 0 }));
  const totals = data.stats.reduce((sum, row) => ({
    views: sum.views + Number(row.view_count || 0),
    likes: sum.likes + Number(row.like_count || 0),
    comments: sum.comments + Number(row.comment_count || 0)
  }), { views: 0, likes: 0, comments: 0 });
  const syncIssues = syncResults.filter(item => !item.synced || item.warning);
  return <><header><h1>Dashboard</h1><button onClick={syncAll} disabled={syncing}>{syncing ? 'Đang sync tất cả…' : 'Sync tất cả kênh'}</button></header>
    {error && <p className="error-message">{error}</p>}
    {syncMessage && <p className="success-message">{syncMessage}</p>}
    {syncError && <p className="error-message">{syncError}</p>}
    {syncIssues.length > 0 && <section className="panel"><h2>Kết quả sync</h2><ul className="sync-result-list">
      {syncIssues.map(item => <li key={item.id}><strong>{item.title || item.id}</strong>: {item.synced ? item.warning : item.error}</li>)}
    </ul>{syncResults.some(item => item.warning) && <p><Link to="/accounts">Mở Ytb Accounts để reconnect và cấp quyền bình luận</Link></p>}</section>}
    <section className="cards">
    <article><span>Channels</span><strong>{data.accounts.length}</strong></article>
    <article><span>Videos</span><strong>{data.stats.length}</strong></article>
    <article><span>Total views</span><strong>{totals.views.toLocaleString()}</strong></article>
    <article><span>Total likes</span><strong>{totals.likes.toLocaleString()}</strong></article>
  </section><VideoStats /><section className="panel"><h2>Pending vs completed uploads</h2>
    <p>{data.tasks.filter(t => t.status === 'pending').length} pending · {data.tasks.filter(t => t.status === 'completed').length} completed</p>
  </section><section className="panel"><h2>Task retry trend</h2><div className="chart">
    <ResponsiveContainer width="100%" height={260}><LineChart data={chart}><XAxis dataKey="index" /><YAxis /><Tooltip /><Line type="monotone" dataKey="retries" stroke="#2563eb" /></LineChart></ResponsiveContainer>
  </div></section></>;
}
