import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/supabase.js';

export default function Videos() {
  const [videos, setVideos] = useState([]);
  const [storageMissing, setStorageMissing] = useState(false);
  const [message, setMessage] = useState('');
  const [messageError, setMessageError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState('');
  const [form, setForm] = useState({ title: '', description: '', fileName: '', fileSize: 0, mimeType: 'video/mp4', tags: '', categoryId: '22' });
  const [file, setFile] = useState(null);
  async function load() { setVideos(await api('/api/videos')); }
  useEffect(() => {
    load().catch(error => { setMessage(error.message); setMessageError(true); });
    api('/api/config/status').then(status => setStorageMissing(!status.storage)).catch(() => {});
  }, []);
  async function submit(event) {
    event.preventDefault();
    if (!file) return;
    setSaving(true);
    setMessage('');
    setMessageError(false);
    try {
      const video = await api('/api/videos', { method: 'POST', body: JSON.stringify({ ...form, fileName: file.name, fileSize: file.size, mimeType: file.type, tags: form.tags.split(',').map(x => x.trim()).filter(Boolean) }) });
      const { url } = await api(`/api/videos/${video.id}/upload-url`, { method: 'POST' });
      let upload;
      try {
        upload = await fetch(url, { method: 'PUT', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
      } catch {
        throw new Error('Could not reach video storage (R2). Check that the R2 bucket CORS settings allow PUT requests from this website.');
      }
      if (!upload.ok) throw new Error(`Storage upload failed (${upload.status}). Check the R2 bucket CORS settings.`);
      setForm({ title: '', description: '', fileName: '', fileSize: 0, mimeType: 'video/mp4', tags: '', categoryId: '22' }); setFile(null); await load();
      setMessage('Video uploaded to storage.');
    } catch (error) {
      setMessage(error.message || 'Could not upload the video.');
      setMessageError(true);
    } finally {
      setSaving(false);
    }
  }
  async function remove(video) {
    const confirmed = window.confirm(`Delete "${video.title}"? This removes the video file from R2 storage and cannot be undone.`);
    if (!confirmed) return;
    setDeletingId(video.id);
    setMessage('');
    setMessageError(false);
    try {
      await api(`/api/videos/${encodeURIComponent(video.id)}`, { method: 'DELETE' });
      await load();
      setMessage('Video deleted from storage.');
    } catch (error) {
      setMessage(error.message || 'Could not delete the video.');
      setMessageError(true);
    } finally {
      setDeletingId('');
    }
  }
  return <><header><h1>Video library</h1></header>{storageMissing && <p className="error-message">Video storage is not configured, so uploads cannot be stored. Set the <code>R2_*</code> values in <code>backend/.env</code>, then restart the backend — see <Link to="/settings">Settings</Link>.</p>}{message && <p className={messageError ? 'error-message' : 'success-message'}>{message}</p>}<form className="panel form" onSubmit={submit}><h2>Add video</h2>
    <input required placeholder="Title" value={form.title} onChange={e => setForm({...form,title:e.target.value})}/>
    <textarea placeholder="Description" value={form.description} onChange={e => setForm({...form,description:e.target.value})}/>
    <input placeholder="Tags, separated by commas" value={form.tags} onChange={e => setForm({...form,tags:e.target.value})}/>
    <input type="file" accept="video/*" onChange={e => setFile(e.target.files?.[0] || null)} />
    <button type="submit" disabled={saving}>{saving ? 'Uploading…' : 'Upload to R2'}</button></form>
    <section className="list">{videos.map(video => <article key={video.id}><div><h3>{video.title}</h3><p>{video.file_name || 'Waiting for upload'} · {video.mime_type || ''}</p></div><button className="secondary-button" onClick={() => remove(video)} disabled={deletingId === video.id}>{deletingId === video.id ? 'Deleting…' : 'Delete'}</button></article>)}</section></>;
}
