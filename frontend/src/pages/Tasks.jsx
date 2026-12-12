import React, { useEffect, useState } from 'react';
import { api } from '../lib/supabase.js';

const EMPTY_YOUTUBE = { accountId: '', videoId: '', title: '', scheduledAt: '', privacyStatus: 'private' };
const EMPTY_X = { accountId: '', videoId: '', content: '', scheduledAt: '' };

function previewText(task) {
  if (task.platform === 'x') {
    if (!task.content) return 'Media post';
    return task.content.length > 90 ? `${task.content.slice(0, 90)}…` : task.content;
  }
  return task.title;
}

export default function Tasks() {
  const [platform, setPlatform] = useState('youtube');
  const [tasks, setTasks] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [xAccounts, setXAccounts] = useState([]);
  const [videos, setVideos] = useState([]);
  const [ytForm, setYtForm] = useState(EMPTY_YOUTUBE);
  const [xForm, setXForm] = useState(EMPTY_X);
  const [notice, setNotice] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);

  async function load() {
    const results = await Promise.allSettled([
      api('/api/tasks'),
      api('/api/x/tasks'),
      api('/api/accounts'),
      api('/api/x/accounts'),
      api('/api/videos')
    ]);
    const [ytTasksResult, xTasksResult, ytAccountsResult, xAccountsResult, videosResult] = results;
    const ytTasks = ytTasksResult.status === 'fulfilled' ? ytTasksResult.value : [];
    const xTasks = xTasksResult.status === 'fulfilled' ? xTasksResult.value : [];
    const ytAccountList = ytAccountsResult.status === 'fulfilled' ? ytAccountsResult.value : [];
    const xAccountList = xAccountsResult.status === 'fulfilled' ? xAccountsResult.value : [];
    setAccounts(ytAccountList);
    setXAccounts(xAccountList);
    setVideos(videosResult.status === 'fulfilled' ? videosResult.value : []);

    const merged = [
      ...ytTasks.map(task => ({
        ...task,
        platform: 'youtube',
        accountLabel: ytAccountList.find(account => account.id === task.account_id)?.channel_title || 'YouTube channel'
      })),
      ...xTasks.map(task => {
        const account = xAccountList.find(item => item.id === task.x_account_id);
        return { ...task, platform: 'x', accountLabel: account ? `@${account.handle}` : 'X account' };
      })
    ].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    setTasks(merged);

    const failure = results.find(result => result.status === 'rejected');
    setLoadError(failure ? failure.reason.message : '');
  }

  useEffect(() => {
    load().catch(error => setLoadError(error.message));
  }, []);

  async function submitYoutube(event) {
    event.preventDefault();
    setSaving(true);
    setNotice(null);
    try {
      await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({ ...ytForm, scheduledAt: ytForm.scheduledAt || null })
      });
      setYtForm(EMPTY_YOUTUBE);
      setNotice({ type: 'success', text: 'YouTube upload task created.' });
      await load();
    } catch (error) {
      setNotice({ type: 'error', text: error.message || 'Could not create the upload task.' });
    } finally {
      setSaving(false);
    }
  }

  async function submitX(event) {
    event.preventDefault();
    if (!xForm.content.trim() && !xForm.videoId) {
      setNotice({ type: 'error', text: 'Add post text or attach a video.' });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      await api('/api/x/tasks', {
        method: 'POST',
        body: JSON.stringify({
          accountId: xForm.accountId,
          content: xForm.content,
          videoId: xForm.videoId || null,
          scheduledAt: xForm.scheduledAt || null
        })
      });
      setXForm(EMPTY_X);
      setNotice({ type: 'success', text: 'X post task created.' });
      await load();
    } catch (error) {
      setNotice({ type: 'error', text: error.message || 'Could not create the X task.' });
    } finally {
      setSaving(false);
    }
  }

  async function cancel(task) {
    try {
      const url = task.platform === 'x'
        ? `/api/x/tasks/${encodeURIComponent(task.id)}/cancel`
        : `/api/tasks/${encodeURIComponent(task.id)}/cancel`;
      await api(url, { method: 'POST' });
      await load();
    } catch (error) {
      setNotice({ type: 'error', text: error.message || 'Could not cancel this task.' });
    }
  }

  return <>
    <header><h1>Upload tasks</h1></header>
    {loadError && <p className="error-message">{loadError}</p>}
    {notice && <p className={notice.type === 'success' ? 'success-message' : 'error-message'}>{notice.text}</p>}

    <section className="panel">
      <h2>Create task</h2>
      <div className="task-platform-picker">
        <label>Platform
          <select value={platform} onChange={event => setPlatform(event.target.value)}>
            <option value="youtube">YouTube upload</option>
            <option value="x">X post (API)</option>
          </select>
        </label>
      </div>

      {platform === 'youtube' ? <form className="form" onSubmit={submitYoutube}>
        <select required value={ytForm.accountId} onChange={event => setYtForm({ ...ytForm, accountId: event.target.value })}>
          <option value="">Select channel</option>
          {accounts.map(account => <option key={account.id} value={account.id}>{account.channel_title}</option>)}
        </select>
        <select required value={ytForm.videoId} onChange={event => setYtForm({ ...ytForm, videoId: event.target.value })}>
          <option value="">Select video</option>
          {videos.map(video => <option key={video.id} value={video.id}>{video.title}</option>)}
        </select>
        <input required placeholder="YouTube title" value={ytForm.title} onChange={event => setYtForm({ ...ytForm, title: event.target.value })} />
        <input type="datetime-local" value={ytForm.scheduledAt} onChange={event => setYtForm({ ...ytForm, scheduledAt: event.target.value })} />
        <select value={ytForm.privacyStatus} onChange={event => setYtForm({ ...ytForm, privacyStatus: event.target.value })}>
          <option value="private">Private</option>
          <option value="unlisted">Unlisted</option>
          <option value="public">Public</option>
        </select>
        <button disabled={saving}>{saving ? 'Creating…' : 'Create task'}</button>
      </form> : <form className="form" onSubmit={submitX}>
        <select required value={xForm.accountId} onChange={event => setXForm({ ...xForm, accountId: event.target.value })}>
          <option value="">Select X account</option>
          {xAccounts.map(account => (
            <option key={account.id} value={account.id}>@{account.handle}{account.email ? ` · ${account.email}` : ''}</option>
          ))}
        </select>
        <textarea
          rows={4}
          maxLength={25000}
          placeholder="Post text (optional when a video is attached)"
          value={xForm.content}
          onChange={event => setXForm({ ...xForm, content: event.target.value })}
        />
        <select value={xForm.videoId} onChange={event => setXForm({ ...xForm, videoId: event.target.value })}>
          <option value="">No media (text only)</option>
          {videos.filter(video => video.file_path).map(video => (
            <option key={video.id} value={video.id}>{video.title}</option>
          ))}
        </select>
        <input type="datetime-local" value={xForm.scheduledAt} onChange={event => setXForm({ ...xForm, scheduledAt: event.target.value })} />
        <button disabled={saving}>{saving ? 'Creating…' : 'Create X task'}</button>
        <small>
          The scheduler posts with the X API using the account's OAuth token and its assigned proxy.
          Connect the account from the X accounts tab first.
        </small>
      </form>}
    </section>

    <section className="list">
      {tasks.map(task => <article key={`${task.platform}-${task.id}`}>
        <div>
          <h3>
            <span className={`task-platform ${task.platform}`}>{task.platform === 'x' ? 'X' : 'YouTube'}</span>
            {previewText(task)}
          </h3>
          <p>{task.accountLabel} · {task.status.replaceAll('_', ' ')} · {task.scheduled_at ? new Date(task.scheduled_at).toLocaleString() : 'Immediately when processed'}</p>
          {task.last_error && <p className="error">{task.last_error}</p>}
        </div>
        {task.status === 'pending' && <button onClick={() => cancel(task)}>Cancel</button>}
      </article>)}
    </section>
    {!tasks.length && <p>No tasks yet.</p>}
  </>;
}
