import React, { useEffect, useState } from 'react';
import { api } from '../lib/supabase.js';

export default function Videos() {
  const [videos, setVideos] = useState([]);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ title: '', description: '', fileName: '', fileSize: 0, mimeType: 'video/mp4', tags: '', categoryId: '22' });
  const [file, setFile] = useState(null);
  async function load() { setVideos(await api('/api/videos')); }
  useEffect(() => { load().catch(error => setMessage(error.message)); }, []);
  async function submit(event) {
    event.preventDefault();
    if (!file) return;
    setSaving(true);
    setMessage('');
    try {
      const video = await api('/api/videos', { method: 'POST', body: JSON.stringify({ ...form, fileName: file.name, fileSize: file.size, mimeType: file.type, tags: form.tags.split(',').map(x => x.trim()).filter(Boolean) }) });
      const { url } = await api(`/api/videos/${video.id}/upload-url`, { method: 'POST' });
      const upload = await fetch(url, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
      if (!upload.ok) throw new Error(`Storage upload failed (${upload.status}). Check the R2 bucket CORS settings.`);
      setForm({ title: '', description: '', fileName: '', fileSize: 0, mimeType: 'video/mp4', tags: '', categoryId: '22' }); setFile(null); await load();
      setMessage('Video uploaded to storage.');
    } catch (error) {
      setMessage(error.message || 'Could not upload the video.');
    } finally {
      setSaving(false);
    }
  }
  return <><header><h1>Video library</h1></header>{message && <p className={message.startsWith('Video uploaded') ? 'success-message' : 'error-message'}>{message}</p>}<form className="panel form" onSubmit={submit}><h2>Add video</h2>
    <input required placeholder="Title" value={form.title} onChange={e => setForm({...form,title:e.target.value})}/>
    <textarea placeholder="Description" value={form.description} onChange={e => setForm({...form,description:e.target.value})}/>
    <input placeholder="Tags, separated by commas" value={form.tags} onChange={e => setForm({...form,tags:e.target.value})}/>
    <input type="file" accept="video/*" onChange={e => setFile(e.target.files?.[0] || null)} />
    <button type="submit" disabled={saving}>{saving ? 'Uploading…' : 'Upload to R2'}</button></form>
    <section className="list">{videos.map(video => <article key={video.id}><div><h3>{video.title}</h3><p>{video.file_name || 'Waiting for upload'} · {video.mime_type || ''}</p></div></article>)}</section></>;
}
