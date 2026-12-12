import React, { useEffect, useState } from 'react';
import { api } from '../lib/supabase.js';

const integrations = [
  { key: 'supabase', label: 'Supabase database', hint: 'SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY' },
  { key: 'googleOAuth', label: 'Google OAuth (YouTube)', hint: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI' },
  { key: 'xOAuth', label: 'X API OAuth (X/Twitter)', hint: 'X_CLIENT_ID, X_CLIENT_SECRET, X_REDIRECT_URI' },
  { key: 'tokenEncryption', label: 'Token encryption key', hint: 'TOKEN_ENCRYPTION_KEY (32-byte base64 or 64 hex characters)' },
  { key: 'storage', label: 'Video storage (Cloudflare R2)', hint: 'R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME' }
];

const emptyForm = {
  googleClientId: '',
  googleClientSecret: '',
  googleRedirectUri: '',
  xClientId: '',
  xClientSecret: '',
  xRedirectUri: '',
  r2AccountId: '',
  r2AccessKeyId: '',
  r2SecretAccessKey: '',
  r2BucketName: '',
  r2Region: 'auto'
};

const emptyClientForm = { name: '', clientId: '', clientSecret: '', redirectUri: '' };

export default function Settings() {
  const [status, setStatus] = useState(null);
  const [saved, setSaved] = useState({ hasGoogleClientSecret: false, hasXClientSecret: false, hasR2AccessKeyId: false, hasR2SecretAccessKey: false });
  const [form, setForm] = useState(emptyForm);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [googleClients, setGoogleClients] = useState([]);
  const [clientForm, setClientForm] = useState(emptyClientForm);
  const [clientBusy, setClientBusy] = useState(false);
  const [clientMessage, setClientMessage] = useState('');
  const [clientError, setClientError] = useState('');

  function loadGoogleClients() {
    api('/api/oauth/google/clients')
      .then(list => { setGoogleClients(list); setClientError(''); })
      .catch(loadError => setClientError(loadError.message));
  }

  async function addGoogleClient(event) {
    event.preventDefault();
    setClientBusy(true);
    setClientError('');
    setClientMessage('');
    try {
      await api('/api/oauth/google/clients', {
        method: 'POST',
        body: JSON.stringify(clientForm)
      });
      setClientForm(emptyClientForm);
      setClientMessage('Google OAuth client added.');
      loadGoogleClients();
    } catch (addError) {
      setClientError(addError.message);
    } finally {
      setClientBusy(false);
    }
  }

  async function deleteGoogleClient(client) {
    if (!window.confirm(`Delete Google OAuth client "${client.name}"?`)) return;
    setClientBusy(true);
    setClientError('');
    setClientMessage('');
    try {
      await api(`/api/oauth/google/clients/${encodeURIComponent(client.id)}`, { method: 'DELETE' });
      setClientMessage('Google OAuth client deleted.');
      loadGoogleClients();
    } catch (deleteError) {
      setClientError(deleteError.message);
    } finally {
      setClientBusy(false);
    }
  }

  function applySettings(data) {
    setStatus(data.status);
    setSaved({
      hasGoogleClientSecret: data.settings.hasGoogleClientSecret,
      hasXClientSecret: data.settings.hasXClientSecret,
      hasR2AccessKeyId: data.settings.hasR2AccessKeyId,
      hasR2SecretAccessKey: data.settings.hasR2SecretAccessKey
    });
    setForm(current => ({
      ...current,
      googleClientId: data.settings.googleClientId || '',
      googleRedirectUri: data.settings.googleRedirectUri || '',
      xClientId: data.settings.xClientId || '',
      xRedirectUri: data.settings.xRedirectUri || '',
      r2AccountId: data.settings.r2AccountId || '',
      r2BucketName: data.settings.r2BucketName || '',
      r2Region: data.settings.r2Region || 'auto',
      googleClientSecret: '',
      xClientSecret: '',
      r2AccessKeyId: '',
      r2SecretAccessKey: ''
    }));
  }

  useEffect(() => {
    api('/api/settings')
      .then(applySettings)
      .catch(statusError => setError(statusError.message || 'Could not read the backend configuration.'));
    loadGoogleClients();
  }, []);

  function update(key, value) {
    setForm(current => ({ ...current, [key]: value }));
  }

  async function submit(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const payload = Object.fromEntries(Object.entries(form).filter(([, value]) => String(value).trim() !== ''));
      const data = await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
      applySettings(data);
      setMessage('Integration settings saved.');
    } catch (saveError) {
      setError(saveError.message || 'Could not save the integration settings.');
    } finally {
      setSaving(false);
    }
  }

  return <>
    <header><h1>Settings</h1></header>
    {error && <p className="error-message">{error}</p>}
    {message && <p className="success-message">{message}</p>}
    <section className="panel">
      <h2>Backend configuration</h2>
      <p>Values saved here are stored in your Supabase project and encrypted with <code>TOKEN_ENCRYPTION_KEY</code>; they are never sent back to the browser. Environment variables in <code>backend/.env</code> are used when a value is not saved in the database.</p>
      {!status && !error && <p className="loading">Checking configuration…</p>}
      {status && <div className="settings-list">
        {integrations.map(item => {
          const configured = item.key === 'googleOAuth'
            ? status.googleOAuth || googleClients.length > 0
            : status[item.key];
          return <div className="settings-row" key={item.key}>
            <span><strong>{item.label}</strong><small>{item.hint}</small></span>
            <span className={`status-pill ${configured ? 'ok' : 'missing'}`}>{configured ? 'Configured' : 'Missing'}</span>
          </div>;
        })}
        <div className="settings-row">
          <span><strong>Upload scheduler</strong><small>SCHEDULER_ENABLED</small></span>
          <span className={`status-pill ${status.scheduler ? 'ok' : 'missing'}`}>{status.scheduler ? 'Enabled' : 'Disabled'}</span>
        </div>
      </div>}
    </section>
    <section className="panel">
      <h2>Google OAuth clients</h2>
      <p>
        One Google OAuth client can authorize many Google/YouTube accounts. Add extra clients only when you need
        separate Google Cloud projects (for example, to get a separate YouTube API quota). Choose the client when
        adding a YouTube account on the Accounts page.
      </p>
      {clientError && <p className="error-message">{clientError}</p>}
      {clientMessage && <p className="success-message">{clientMessage}</p>}
      <form className="form" onSubmit={addGoogleClient}>
        <input required placeholder="Client name (e.g. Project A)" value={clientForm.name} onChange={event => setClientForm({ ...clientForm, name: event.target.value })} />
        <input required placeholder="Google OAuth client ID" value={clientForm.clientId} onChange={event => setClientForm({ ...clientForm, clientId: event.target.value })} />
        <input required type="password" autoComplete="new-password" placeholder="Google OAuth client secret" value={clientForm.clientSecret} onChange={event => setClientForm({ ...clientForm, clientSecret: event.target.value })} />
        <input placeholder="Authorized redirect URI (defaults to the backend callback)" value={clientForm.redirectUri} onChange={event => setClientForm({ ...clientForm, redirectUri: event.target.value })} />
        <button type="submit" disabled={clientBusy}>{clientBusy ? 'Saving…' : 'Add Google OAuth client'}</button>
      </form>
      <div className="list">
        {googleClients.map(client => <article key={client.id}>
          <div className="channel-info">
            <strong>{client.name}</strong>
            <small>{client.client_id}{client.redirect_uri ? ` · ${client.redirect_uri}` : ''}</small>
          </div>
          <button className="secondary-button" disabled={clientBusy} onClick={() => deleteGoogleClient(client)}>Delete</button>
        </article>)}
        {!googleClients.length && !clientError && <p>No extra Google OAuth clients. The default client above is used.</p>}
      </div>
    </section>
    {status && <form className="panel form" onSubmit={submit}>
      <h2>Default Google OAuth (fallback)</h2>
      {!status.tokenEncryption && <p className="error-message">Set <code>TOKEN_ENCRYPTION_KEY</code> in <code>backend/.env</code> (for example <code>openssl rand -hex 32</code>) and restart the backend before saving secrets.</p>}
      <input placeholder="Google OAuth client ID" value={form.googleClientId} onChange={event => update('googleClientId', event.target.value)} />
      <input type="password" autoComplete="new-password" placeholder={saved.hasGoogleClientSecret ? 'Client secret saved — leave blank to keep' : 'Google OAuth client secret'} value={form.googleClientSecret} onChange={event => update('googleClientSecret', event.target.value)} />
      <input placeholder="Authorized redirect URI (e.g. http://localhost:3001/api/oauth/google/callback)" value={form.googleRedirectUri} onChange={event => update('googleRedirectUri', event.target.value)} />
      <h2>X API OAuth (X/Twitter)</h2>
      <p>Create an app in the X Developer Portal with OAuth 2.0 enabled, then paste its client credentials. The callback URL must exactly match the redirect URI below.</p>
      <input placeholder="X OAuth 2.0 client ID" value={form.xClientId} onChange={event => update('xClientId', event.target.value)} />
      <input type="password" autoComplete="new-password" placeholder={saved.hasXClientSecret ? 'X client secret saved — leave blank to keep' : 'X OAuth 2.0 client secret'} value={form.xClientSecret} onChange={event => update('xClientSecret', event.target.value)} />
      <input placeholder="X redirect URI (e.g. http://localhost:3001/api/x/oauth/callback)" value={form.xRedirectUri} onChange={event => update('xRedirectUri', event.target.value)} />
      <h2>Video storage (Cloudflare R2)</h2>
      <input placeholder="R2 account ID" value={form.r2AccountId} onChange={event => update('r2AccountId', event.target.value)} />
      <input type="password" autoComplete="new-password" placeholder={saved.hasR2AccessKeyId ? 'R2 access key ID saved — leave blank to keep' : 'R2 access key ID'} value={form.r2AccessKeyId} onChange={event => update('r2AccessKeyId', event.target.value)} />
      <input type="password" autoComplete="new-password" placeholder={saved.hasR2SecretAccessKey ? 'R2 secret access key saved — leave blank to keep' : 'R2 secret access key'} value={form.r2SecretAccessKey} onChange={event => update('r2SecretAccessKey', event.target.value)} />
      <input placeholder="R2 bucket name" value={form.r2BucketName} onChange={event => update('r2BucketName', event.target.value)} />
      <input placeholder="R2 region (auto)" value={form.r2Region} onChange={event => update('r2Region', event.target.value)} />
      <button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save integration settings'}</button>
    </form>}
    {status && ((!status.googleOAuth && !googleClients.length) || !status.xOAuth || !status.storage) && <section className="panel">
      <h2>Next steps</h2>
      {!status.googleOAuth && !googleClients.length && <p>To connect channels and load statistics, create a Google Cloud OAuth client with the YouTube Data API v3 enabled and set its ID, secret, and redirect URI above. Details are in <code>docs/DEPLOYMENT.md</code>.</p>}
      {!status.xOAuth && <p>To post to X automatically, create an X Developer app with OAuth 2.0 and set its client ID, client secret, and redirect URI above. Then connect each X account from the X accounts tab.</p>}
      {!status.storage && <p>To store videos before upload, create a private Cloudflare R2 bucket and set the <code>R2_*</code> values above. Details are in <code>docs/DEPLOYMENT.md</code>.</p>}
    </section>}
  </>;
}

