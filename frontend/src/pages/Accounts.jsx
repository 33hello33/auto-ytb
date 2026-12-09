import React, { useEffect, useState } from 'react';
import { api } from '../lib/supabase.js';

const oauthMessages = {
  connected: 'Google account connected. Channels returned by YouTube are now listed.',
  no_channels: 'Google authorization succeeded, but YouTube returned no channels for this identity. The Google account chooser is not a Brand Account picker; check this identity’s channel access, then reconnect.',
  denied: 'Google authorization was cancelled.',
  failed: 'Could not connect the Google account. Please try again.',
};

export default function Accounts() {
  const [accounts, setAccounts] = useState([]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [busyAccountId, setBusyAccountId] = useState('');

  async function load() {
    try {
      setAccounts(await api('/api/youtube/accounts'));
      setError('');
    } catch (loadError) {
      setError(loadError.message);
    }
  }

  useEffect(() => {
    load();
    const oauthResult = new URLSearchParams(window.location.search).get('oauth');
    if (oauthResult && oauthMessages[oauthResult]) {
      setMessage(oauthMessages[oauthResult]);
      window.history.replaceState({}, '', `${window.location.pathname}${window.location.hash}`);
    }
  }, []);

  async function connect() {
    setError('');
    try {
      const { url } = await api('/api/youtube/oauth/start');
      window.location.assign(url);
    } catch (connectError) {
      setError(connectError.message);
    }
  }

  async function refresh() {
    setRefreshing(true);
    setError('');
    setMessage('');
    try {
      const { results } = await api('/api/youtube/accounts/refresh', { method: 'POST' });
      const needsReconnect = results.some(result => result.status === 'reauth_required');
      const hasErrors = results.some(result => result.status === 'error');
      setMessage(needsReconnect
        ? 'Some Google connections need authorization again.'
        : hasErrors
          ? 'Some Google connections could not be refreshed.'
          : 'YouTube channels were refreshed.');
      await load();
    } catch (refreshError) {
      setError(refreshError.message);
    } finally {
      setRefreshing(false);
    }
  }

  async function checkStatus(account) {
    setBusyAccountId(account.id);
    setError('');
    try {
      const result = await api(`/api/youtube/accounts/${encodeURIComponent(account.id)}/status`);
      setMessage(result.accessible
        ? `${account.channel_title} is connected.`
        : `${account.channel_title} is not currently accessible. Reconnect Google if needed.`);
      await load();
    } catch (statusError) {
      setError(statusError.message);
      await load();
    } finally {
      setBusyAccountId('');
    }
  }

  async function remove(account) {
    const confirmed = window.confirm(
      `Remove ${account.channel_title || 'this channel'}? If it is the last channel on its Google connection, the app will also revoke that Google authorization.`,
    );
    if (!confirmed) return;
    setBusyAccountId(account.id);
    setError('');
    try {
      await api(`/api/youtube/accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
      setMessage(`${account.channel_title || 'Channel'} was removed.`);
      await load();
    } catch (removeError) {
      setError(removeError.message);
    } finally {
      setBusyAccountId('');
    }
  }

  return <><header><h1>YouTube accounts</h1><div className="account-actions" style={{ display: 'flex', gap: 8 }}>
    <button onClick={refresh} disabled={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh channels'}</button>
    <button onClick={connect}>Add YouTube account</button>
  </div></header>
    {message && <p className="success-message">{message}</p>}
    {error && <p className="error">{error}</p>}
    <section className="grid">{accounts.map(account => <article className="channel" key={account.id}>
      {account.channel_thumbnail && <img src={account.channel_thumbnail} alt="" />}
      <div className="channel-info">
        <h3>{account.channel_title}</h3>
        <p>{account.channel_id}</p>
        <span className={`status ${account.status}`}>{account.status.replaceAll('_', ' ')}</span>
        <div className="channel-actions" style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <button onClick={() => checkStatus(account)} disabled={busyAccountId === account.id}>Check status</button>
          <button className="secondary-button" onClick={() => remove(account)} disabled={busyAccountId === account.id}>Remove</button>
        </div>
      </div>
    </article>)}</section>
    {!accounts.length && !error && <p>No YouTube channels connected yet.</p>}
  </>;
}
