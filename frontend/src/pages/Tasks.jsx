import React, { useEffect, useState } from 'react';
import { api } from '../lib/supabase.js';

export default function Tasks() {
  const [tasks, setTasks] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [videos, setVideos] = useState([]);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ accountId: '', videoId: '', title: '', scheduledAt: '', privacyStatus: 'private' });
  async function load() { const [t,a,v] = await Promise.all([api('/api/tasks'),api('/api/accounts'),api('/api/videos')]); setTasks(t); setAccounts(a); setVideos(v); }
  useEffect(() => { load().catch(error => setMessage(error.message)); }, []);
  async function submit(event) {
    event.preventDefault();
    setSaving(true);
    setMessage('');
    try {
      await api('/api/tasks',{method:'POST',body:JSON.stringify({...form,scheduledAt:form.scheduledAt || null})});
      setForm({ accountId:'',videoId:'',title:'',scheduledAt:'',privacyStatus:'private' });
      await load();
    } catch (error) {
      setMessage(error.message || 'Could not create the upload task.');
    } finally {
      setSaving(false);
    }
  }
  async function cancel(id) {
    try { await api(`/api/tasks/${id}/cancel`,{method:'POST'}); await load(); }
    catch (error) { setMessage(error.message || 'Could not cancel this task.'); }
  }
  return <><header><h1>Upload tasks</h1></header>{message && <p className="error-message">{message}</p>}<form className="panel form" onSubmit={submit}>
    <select required value={form.accountId} onChange={e=>setForm({...form,accountId:e.target.value})}><option value="">Select channel</option>{accounts.map(a=> <option key={a.id} value={a.id}>{a.channel_title}</option>)}</select>
    <select required value={form.videoId} onChange={e=>setForm({...form,videoId:e.target.value})}><option value="">Select video</option>{videos.map(v=> <option key={v.id} value={v.id}>{v.title}</option>)}</select>
    <input required placeholder="YouTube title" value={form.title} onChange={e=>setForm({...form,title:e.target.value})}/>
    <input type="datetime-local" value={form.scheduledAt} onChange={e=>setForm({...form,scheduledAt:e.target.value})}/>
    <select value={form.privacyStatus} onChange={e=>setForm({...form,privacyStatus:e.target.value})}><option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option></select>
    <button disabled={saving}>{saving ? 'Creating…' : 'Create task'}</button></form><section className="list">{tasks.map(task=> <article key={task.id}><div><h3>{task.title}</h3><p>{task.status} · {task.scheduled_at ? new Date(task.scheduled_at).toLocaleString() : 'Immediately when processed'}</p>{task.last_error && <p className="error">{task.last_error}</p>}</div>{task.status==='pending'&&<button onClick={()=>cancel(task.id)}>Cancel</button>}</article>)}</section></>;
}
