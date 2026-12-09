import React, { useEffect, useState } from 'react';
import { Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api } from '../lib/supabase.js';

export default function Dashboard() {
  const [data, setData] = useState({ accounts: [], videos: [], tasks: [] });
  const [error, setError] = useState('');
  useEffect(() => {
    Promise.all([api('/api/accounts'), api('/api/videos'), api('/api/tasks')])
      .then(([accounts, videos, tasks]) => setData({ accounts, videos, tasks }))
      .catch(error => setError(error.message || 'Could not load dashboard data.'));
  }, []);
  const chart = data.tasks.slice(0, 10).reverse().map((task, index) => ({ index: index + 1, retries: task.retry_count || 0 }));
  return <><header><h1>Dashboard</h1></header>{error && <p className="error-message">{error}</p>}<section className="cards">
    <article><span>Channels</span><strong>{data.accounts.length}</strong></article>
    <article><span>Videos</span><strong>{data.videos.length}</strong></article>
    <article><span>Pending</span><strong>{data.tasks.filter(t => t.status === 'pending').length}</strong></article>
    <article><span>Completed</span><strong>{data.tasks.filter(t => t.status === 'completed').length}</strong></article>
  </section><section className="panel"><h2>Task retry trend</h2><div className="chart">
    <ResponsiveContainer width="100%" height={260}><LineChart data={chart}><XAxis dataKey="index" /><YAxis /><Tooltip /><Line type="monotone" dataKey="retries" stroke="#2563eb" /></LineChart></ResponsiveContainer>
  </div></section></>;
}
