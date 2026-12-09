import React, { useEffect, useState } from 'react';
import { Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { supabase, supabaseConfigError } from './lib/supabase.js';
import Accounts from './pages/Accounts.jsx';
import Videos from './pages/Videos.jsx';
import Tasks from './pages/Tasks.jsx';
import Dashboard from './pages/Dashboard.jsx';

export default function App() {
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);
  const [email, setEmail] = useState('');
  const [authMessage, setAuthMessage] = useState('');
  const [authError, setAuthError] = useState('');
  const location = useLocation();

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      return undefined;
    }

    let active = true;
    let subscription;
    supabase.auth.getSession()
      .then(({ data, error }) => {
        if (!active) return;
        if (error) setAuthError(error.message);
        setSession(data?.session ?? null);
      })
      .catch(error => {
        if (active) setAuthError(error.message || 'Could not check the Supabase session.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    const listener = supabase.auth.onAuthStateChange((_event, value) => {
      if (active) setSession(value);
    });
    subscription = listener.data?.subscription;

    return () => {
      active = false;
      subscription?.unsubscribe();
    };
  }, []);

  async function signIn(event) {
    event.preventDefault();
    if (!supabase) return;
    setAuthError('');
    setAuthMessage('');
    try {
      const { error } = await supabase.auth.signInWithOtp({
        email,
        options: { emailRedirectTo: window.location.origin }
      });
      if (error) throw error;
      setAuthMessage('Check your email for a sign-in link.');
    } catch (error) {
      setAuthError(error.message || 'Could not send the sign-in link.');
    }
  }

  return <div className="app"><aside>
    <h2>YT Manager</h2>
    <nav>
      <Link className={location.pathname === '/' ? 'active' : ''} to="/">Dashboard</Link>
      <Link className={location.pathname === '/accounts' ? 'active' : ''} to="/accounts">Accounts</Link>
      <Link className={location.pathname === '/videos' ? 'active' : ''} to="/videos">Video library</Link>
      <Link className={location.pathname === '/tasks' ? 'active' : ''} to="/tasks">Upload tasks</Link>
    </nav>
    {session && <button className="signout" onClick={() => supabase?.auth.signOut()}>Sign out</button>}
  </aside><main className="content">
    {(supabaseConfigError || authError || (!session && !loading)) && (
      <section className={`connection-banner ${supabaseConfigError ? 'connection-error' : ''}`}>
        <div>
          <strong>{supabaseConfigError ? 'Preview mode' : authError ? 'Authentication issue' : 'Not connected'}</strong>
          <p>{supabaseConfigError || authError || 'Sign in to load your YouTube channels, videos, and upload tasks.'}</p>
        </div>
        {!supabaseConfigError && !session && (
          <form className="inline-signin" onSubmit={signIn}>
            <input
              type="email"
              required
              aria-label="Email for sign-in link"
              value={email}
              onChange={event => setEmail(event.target.value)}
              placeholder="you@example.com"
            />
            <button type="submit">Send sign-in link</button>
          </form>
        )}
      </section>
    )}
    {authMessage && <p className="success-message">{authMessage}</p>}
    {loading && <p className="loading">Checking sign-in status…</p>}
    <Routes>
    <Route path="/" element={<Dashboard />} />
    <Route path="/accounts" element={<Accounts />} />
    <Route path="/videos" element={<Videos />} />
    <Route path="/tasks" element={<Tasks />} />
    <Route path="*" element={<Navigate to="/" />} />
  </Routes></main></div>;
}
