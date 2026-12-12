import React, { useEffect, useState } from 'react';
import { Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api } from '../lib/supabase.js';
import VideoStats from '../components/VideoStats.jsx';

export default function Dashboard() {
  const [data, setData] = useState({ accounts: [], videos: [], tasks: [], stats: [] });
  const [error, setError] = useState('');
  useEffect(() => {
    Promise.all([api('/api/accounts'), api('/api/videos'), api('/api/tasks'), api('/api/stats')])
      .then(([accounts, videos, tasks, stats]) => setData({ accounts, videos, tasks, stats }))
      .catch(error => setError(error.message || 'Could not load dashboard data.'));
  }, []);
  const chart = data.tasks.slice(0, 10).reverse().map((task, index) => ({ index: index + 1, retries: task.retry_count || 0 }));
  const totals = data.stats.reduce((sum, row) => ({
    views: sum.views + Number(row.view_count || 0),
    likes: sum.likes + Number(row.like_count || 0),
    comments: sum.comments + Number(row.comment_count || 0)
  }), { views: 0, likes: 0, comments: 0 });
  return <><header><h1>Dashboard</h1></header>{error && <p className="error-message">{error}</p>}<section className="cards">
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
