import React, { useEffect, useState } from 'react';
import { Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { supabase, api } from './lib/supabase.js';
import Accounts from './pages/Accounts.jsx';
import Videos from './pages/Videos.jsx';
import Tasks from './pages/Tasks.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Settings from './pages/Settings.jsx';
import Browser from './pages/Browser.jsx';
import XAccounts from './pages/XAccounts.jsx';
import AccountsTable from './pages/AccountsTable.jsx';

export default function App() {
  const [session, setSession] = useState(null);
  const [localAuth, setLocalAuth] = useState(false);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState('');
  const location = useLocation();

  useEffect(() => {
    let active = true;
    let subscription;

    const mode = api('/api/auth/mode')
      .then(result => Boolean(result?.localAuth))
      .catch(error => {
        if (active) setAuthError(error.message || 'Could not reach the backend.');
        return false;
      });

    const current = supabase
      ? supabase.auth.getSession()
        .then(({ data, error }) => {
          if (error && active) setAuthError(error.message);
          return data?.session ?? null;
        })
        .catch(error => {
          if (active) setAuthError(error.message || 'Could not check the Supabase session.');
          return null;
        })
      : Promise.resolve(null);

    Promise.all([mode, current]).then(([local, value]) => {
      if (!active) return;
      setLocalAuth(local);
      setSession(value);
      setLoading(false);
    });

    if (supabase) {
      const listener = supabase.auth.onAuthStateChange((_event, value) => {
        if (active) setSession(value);
      });
      subscription = listener.data?.subscription;
    }

    return () => {
      active = false;
      subscription?.unsubscribe();
    };
  }, []);

  const authenticated = Boolean(session) || localAuth;

  return <div className="app"><aside>
    <h2>YT Manager</h2>
    <nav>
      <Link className={location.pathname === '/' ? 'active' : ''} to="/">Dashboard</Link>
      <Link className={location.pathname === '/accounts' ? 'active' : ''} to="/accounts">Ytb Accounts</Link>
      <Link className={location.pathname === '/x' ? 'active' : ''} to="/x">X accounts</Link>
      <Link className={location.pathname === '/accounts-table' ? 'active' : ''} to="/accounts-table">Bảng tài khoản</Link>
      <Link className={location.pathname === '/browser' ? 'active' : ''} to="/browser">Chromium</Link>
      <Link className={location.pathname === '/videos' ? 'active' : ''} to="/videos">Video library</Link>
      <Link className={location.pathname === '/tasks' ? 'active' : ''} to="/tasks">Upload tasks</Link>
      <Link className={location.pathname === '/settings' ? 'active' : ''} to="/settings">Settings</Link>
    </nav>
    {session && <button className="signout" onClick={() => supabase?.auth.signOut()}>Sign out</button>}
  </aside><main className="content">
    {!loading && !authenticated && (
      <section className="connection-banner connection-error">
        <div>
          <strong>{authError ? 'Authentication issue' : 'Not connected'}</strong>
          <p>{authError || 'Local sign-in is off. Set LOCAL_AUTH=true in backend/.env to use this app as a single user.'}</p>
        </div>
      </section>
    )}
    {loading && <p className="loading">Checking backend status…</p>}
    {!loading && authenticated && (
      <Routes>
        <Route path="/" element={<Dashboard />} />
        <Route path="/accounts" element={<Accounts />} />
        <Route path="/x" element={<XAccounts />} />
        <Route path="/accounts-table" element={<AccountsTable />} />
        <Route path="/browser" element={<Browser />} />
        <Route path="/videos" element={<Videos />} />
        <Route path="/tasks" element={<Tasks />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="*" element={<Navigate to="/" />} />
      </Routes>
    )}</main></div>;
}
