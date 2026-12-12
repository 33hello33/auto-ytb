import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/supabase.js';

const sortOptions = [
  { key: 'published_at', label: 'Upload date' },
  { key: 'view_count', label: 'Views' },
  { key: 'like_count', label: 'Likes' },
  { key: 'comment_count', label: 'Comments' }
];

function sortValue(row, key) {
  if (key === 'published_at') {
    if (!row.published_at) return 0;
    return new Date(row.published_at).getTime();
  }
  if (key === 'view_count') return Number(row.view_count || 0);
  if (key === 'like_count') return Number(row.like_count || 0);
  if (key === 'comment_count') return Number(row.comment_count || 0);
  return 0;
}

function formatDate(value) {
  return value ? new Date(value).toLocaleString() : 'Unknown';
}

export default function VideoStats() {
  const [rows, setRows] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [sortKey, setSortKey] = useState('published_at');
  const [sortDirection, setSortDirection] = useState('desc');
  const [expandedId, setExpandedId] = useState('');
  const [comments, setComments] = useState({});
  const [commentsBusy, setCommentsBusy] = useState('');
  const [replyTarget, setReplyTarget] = useState({});
  const [replyText, setReplyText] = useState('');
  const [replyBusy, setReplyBusy] = useState(false);

  useEffect(() => {
    api('/api/stats')
      .then(setRows)
      .catch(error => setError(error.message || 'Could not load video statistics.'))
      .finally(() => setLoading(false));
  }, []);

  const sorted = useMemo(() => {
    const direction = sortDirection === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => (sortValue(a, sortKey) - sortValue(b, sortKey)) * direction);
  }, [rows, sortKey, sortDirection]);

  function changeSort(key) {
    if (key === sortKey) {
      setSortDirection(current => (current === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortKey(key);
    setSortDirection(key === 'published_at' ? 'desc' : 'asc');
  }

  async function loadComments(videoId, refresh) {
    setCommentsBusy(videoId);
    setError('');
    try {
      const list = await api(`/api/videos/${encodeURIComponent(videoId)}/comments${refresh ? '?refresh=1' : ''}`);
      setComments(current => ({ ...current, [videoId]: list }));
    } catch (loadError) {
      setError(loadError.message || 'Could not load comments.');
    } finally {
      setCommentsBusy('');
    }
  }

  async function toggle(row) {
    if (expandedId === row.youtube_video_id) {
      setExpandedId('');
      return;
    }
    setExpandedId(row.youtube_video_id);
    setReplyTarget({});
    setReplyText('');
    if (!comments[row.youtube_video_id]) await loadComments(row.youtube_video_id, false);
  }

  async function submitReply(commentId, videoId) {
    const text = replyText.trim();
    if (!text) return;
    setReplyBusy(true);
    setError('');
    try {
      await api(`/api/comments/${encodeURIComponent(commentId)}/reply`, { method: 'POST', body: JSON.stringify({ text }) });
      setReplyText('');
      setReplyTarget({});
      await loadComments(videoId, false);
    } catch (replyError) {
      setError(replyError.message || 'Could not post the reply.');
    } finally {
      setReplyBusy(false);
    }
  }

  const arrow = sortDirection === 'asc' ? '▲' : '▼';

  return <section className="panel">
    <div className="stats-header">
      <h2>Video statistics</h2>
      <div className="stats-sort">
        <span>Sort by</span>
        {sortOptions.map(option => <button
          key={option.key}
          type="button"
          className={`sort-button ${sortKey === option.key ? 'active' : ''}`}
          onClick={() => changeSort(option.key)}
        >{option.label}{sortKey === option.key ? ` ${arrow}` : ''}</button>)}
      </div>
    </div>
    {error && <p className="error-message">{error}</p>}
    {loading && <p className="loading">Loading statistics…</p>}
    {!loading && !sorted.length && <p className="loading">No statistics yet. Connect a channel, then use Sync stats on the Accounts page.</p>}
    {sorted.length > 0 && <div className="video-stats">
      {sorted.map(row => {
        const videoId = row.youtube_video_id;
        const isOpen = expandedId === videoId;
        const videoComments = comments[videoId] || [];
        const topLevel = videoComments.filter(comment => !comment.parent_comment_id);
        const repliesByParent = videoComments.reduce((acc, comment) => {
          if (comment.parent_comment_id) {
            acc[comment.parent_comment_id] = [...(acc[comment.parent_comment_id] || []), comment];
          }
          return acc;
        }, {});
        return <article className={`video-row ${isOpen ? 'expanded' : ''}`} key={`${row.account_id}-${videoId}`}>
          <button type="button" className="video-summary" onClick={() => toggle(row)}>
            <img
              className="video-thumb"
              src={row.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`}
              alt=""
              loading="lazy"
            />
            <span className="video-main">
              <strong>{row.video_title || videoId}</strong>
              <small>
                {formatDate(row.published_at)}
                {row.channel_title ? ` · ${row.channel_title}` : ''}
                {' · '}
                <span className="video-id">{videoId}</span>
              </small>
            </span>
            <span className="video-metrics">
              <span><b>{Number(row.view_count || 0).toLocaleString()}</b> views</span>
              <span><b>{Number(row.like_count || 0).toLocaleString()}</b> likes</span>
              <span><b>{Number(row.comment_count || 0).toLocaleString()}</b> comments</span>
            </span>
          </button>
          {isOpen && <div className="video-detail">
            <div className="video-detail-actions">
              <a href={`https://www.youtube.com/watch?v=${videoId}`} target="_blank" rel="noreferrer">Open on YouTube</a>
              <button type="button" className="secondary-button" disabled={commentsBusy === videoId} onClick={() => loadComments(videoId, true)}>
                {commentsBusy === videoId ? 'Loading…' : 'Load latest from YouTube'}
              </button>
            </div>
            {commentsBusy === videoId && !videoComments.length && <p className="loading">Loading comments…</p>}
            {!commentsBusy && !topLevel.length && <p className="loading">No comments stored for this video. Use “Load latest from YouTube”.</p>}
            <div className="comment-list">
              {topLevel.map(comment => <div className="comment" key={comment.id}>
                <div className="comment-head">
                  <strong>{comment.author_name || 'Unknown author'}</strong>
                  {comment.is_channel_owner && <span className="owner-badge">You</span>}
                  <small>{formatDate(comment.published_at)}</small>
                </div>
                <p className="comment-text">{comment.comment_text}</p>
                {replyTarget[comment.id]
                  ? <div className="reply-form">
                    <textarea
                      rows={2}
                      autoFocus
                      placeholder={`Reply to ${comment.author_name || 'comment'}…`}
                      value={replyText}
                      onChange={event => setReplyText(event.target.value)}
                    />
                    <div className="reply-actions">
                      <button type="button" disabled={replyBusy || !replyText.trim()} onClick={() => submitReply(comment.comment_id, videoId)}>
                        {replyBusy ? 'Sending…' : 'Send reply'}
                      </button>
                      <button type="button" className="secondary-button" onClick={() => { setReplyTarget({}); setReplyText(''); }}>Cancel</button>
                    </div>
                  </div>
                  : <button type="button" className="link-button" onClick={() => { setReplyTarget({ [comment.id]: true }); setReplyText(''); }}>Reply</button>}
                {(repliesByParent[comment.comment_id] || []).map(reply => <div className="comment reply" key={reply.id}>
                  <div className="comment-head">
                    <strong>{reply.author_name || 'Unknown author'}</strong>
                    {reply.is_channel_owner && <span className="owner-badge">You</span>}
                    <small>{formatDate(reply.published_at)}</small>
                  </div>
                  <p className="comment-text">{reply.comment_text}</p>
                </div>)}
              </div>)}
            </div>
          </div>}
        </article>;
      })}
    </div>}
  </section>;
}
