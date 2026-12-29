import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/supabase.js';

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatLocalDateTime(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultScheduledAt() {
  const now = new Date();
  now.setSeconds(0, 0);
  return formatLocalDateTime(now);
}

function shiftScheduledDate(value, days) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return defaultScheduledAt();
  date.setDate(date.getDate() + days);
  return formatLocalDateTime(date);
}

function toLocalDateTimeInput(iso) {
  if (!iso) return defaultScheduledAt();
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return defaultScheduledAt();
  return formatLocalDateTime(date);
}

function emptyYoutubeForm() {
  return { accountId: '', videoId: '', title: '', scheduledAt: defaultScheduledAt() };
}

function emptyXForm() {
  return { accountId: '', videoId: '', content: '', scheduledAt: defaultScheduledAt() };
}

function ScheduleField({ value, onChange }) {
  return <div className="schedule-field">
    <button type="button" className="secondary-button" aria-label="Previous day" onClick={() => onChange(shiftScheduledDate(value, -1))}>-</button>
    <input type="datetime-local" value={value} onChange={event => onChange(event.target.value)} />
    <button type="button" className="secondary-button" aria-label="Next day" onClick={() => onChange(shiftScheduledDate(value, 1))}>+</button>
  </div>;
}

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
  const [ytForm, setYtForm] = useState(emptyYoutubeForm);
  const [xForm, setXForm] = useState(emptyXForm);
  const [editingTask, setEditingTask] = useState(null);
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
    const editing = editingTask?.platform === 'youtube';
    setSaving(true);
    setNotice(null);
    try {
      await api(editing ? `/api/tasks/${encodeURIComponent(editingTask.id)}` : '/api/tasks', {
        method: editing ? 'PATCH' : 'POST',
        body: JSON.stringify({
          ...ytForm,
          scheduledAt: ytForm.scheduledAt ? new Date(ytForm.scheduledAt).toISOString() : null
        })
      });
      setEditingTask(null);
      setYtForm(emptyYoutubeForm());
      setNotice({ type: 'success', text: editing ? 'YouTube upload task updated.' : 'YouTube upload task created.' });
      await load();
    } catch (error) {
      setNotice({ type: 'error', text: error.message || 'Could not save the upload task.' });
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
    const editing = editingTask?.platform === 'x';
    setSaving(true);
    setNotice(null);
    try {
      await api(editing ? `/api/x/tasks/${encodeURIComponent(editingTask.id)}` : '/api/x/tasks', {
        method: editing ? 'PATCH' : 'POST',
        body: JSON.stringify({
          accountId: xForm.accountId,
          content: xForm.content,
          videoId: xForm.videoId || null,
          scheduledAt: xForm.scheduledAt ? new Date(xForm.scheduledAt).toISOString() : null
        })
      });
      setEditingTask(null);
      setXForm(emptyXForm());
      setNotice({ type: 'success', text: editing ? 'X post task updated.' : 'X post task created.' });
      await load();
    } catch (error) {
      setNotice({ type: 'error', text: error.message || 'Could not save the X task.' });
    } finally {
      setSaving(false);
    }
  }

  function startEdit(task) {
    setNotice(null);
    setPlatform(task.platform);
    setEditingTask(task);
    if (task.platform === 'x') {
      setYtForm(emptyYoutubeForm());
      setXForm({
        accountId: task.x_account_id || '',
        videoId: task.video_id || '',
        content: task.content || '',
        scheduledAt: toLocalDateTimeInput(task.scheduled_at)
      });
    } else {
      setXForm(emptyXForm());
      setYtForm({
        accountId: task.account_id || '',
        videoId: task.video_id || '',
        title: task.title || '',
        scheduledAt: toLocalDateTimeInput(task.scheduled_at)
      });
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function cancelEdit() {
    if (editingTask?.platform === 'youtube') setYtForm(emptyYoutubeForm());
    if (editingTask?.platform === 'x') setXForm(emptyXForm());
    setEditingTask(null);
  }

  function changePlatform(event) {
    const nextPlatform = event.target.value;
    if (editingTask && editingTask.platform !== nextPlatform) cancelEdit();
    setPlatform(nextPlatform);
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

  async function retry(task) {
    try {
      const url = task.platform === 'x'
        ? `/api/x/tasks/${encodeURIComponent(task.id)}/retry`
        : `/api/tasks/${encodeURIComponent(task.id)}/retry`;
      await api(url, { method: 'POST' });
      await load();
    } catch (error) {
      setNotice({ type: 'error', text: error.message || 'Could not retry this task.' });
    }
  }

  return <>
    <header><h1>Upload tasks</h1></header>
    {loadError && <p className="error-message">{loadError}</p>}
    {accounts.some(account => account.status === 'reauth_required') && <p className="error-message">
      Some YouTube channels need Google authorization again. <Link to="/accounts">Reconnect in Ytb Accounts</Link>, then press Retry on failed tasks.
    </p>}
    {notice && <p className={notice.type === 'success' ? 'success-message' : 'error-message'}>{notice.text}</p>}

    <section className="panel">
      <h2>{editingTask ? 'Edit task' : 'Create task'}</h2>
      <div className="task-platform-picker">
        <label>Platform
          <select value={platform} onChange={changePlatform}>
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
        <ScheduleField value={ytForm.scheduledAt} onChange={scheduledAt => setYtForm(current => ({ ...current, scheduledAt }))} />
        <p className="form-note">Công khai ngay khi đăng · Không dành cho trẻ em. Giới hạn 18+ (age restriction) phải bật thủ công trong YouTube Studio vì API không hỗ trợ.</p>
        <div className="form-actions">
          <button disabled={saving}>{saving ? 'Saving…' : editingTask?.platform === 'youtube' ? 'Save changes' : 'Create task'}</button>
          {editingTask?.platform === 'youtube' && <button type="button" className="secondary-button" onClick={cancelEdit}>Cancel edit</button>}
        </div>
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
        <ScheduleField value={xForm.scheduledAt} onChange={scheduledAt => setXForm(current => ({ ...current, scheduledAt }))} />
        <div className="form-actions">
          <button disabled={saving}>{saving ? 'Saving…' : editingTask?.platform === 'x' ? 'Save changes' : 'Create X task'}</button>
          {editingTask?.platform === 'x' && <button type="button" className="secondary-button" onClick={cancelEdit}>Cancel edit</button>}
        </div>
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
        <div className="task-actions">
          {['pending', 'failed'].includes(task.status) && <button className="secondary-button" onClick={() => startEdit(task)}>Edit</button>}
          {task.status === 'pending' && <button onClick={() => cancel(task)}>Cancel</button>}
          {task.status === 'failed' && <button onClick={() => retry(task)}>Retry</button>}
        </div>
      </article>)}
    </section>
    {!tasks.length && <p>No tasks yet.</p>}
  </>;
}
