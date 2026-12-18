import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, authToken, websocketUrl } from '../lib/supabase.js';

const QUICK_LINKS = [
  ['Google', 'https://accounts.google.com/'],
  ['Gmail', 'https://mail.google.com/'],
  ['X', 'https://x.com/home'],
  ['TikTok', 'https://www.tiktok.com/'],
  ['Facebook', 'https://www.facebook.com/']
];

const SPECIAL_KEYS = new Set([
  'Enter', 'Tab', 'Backspace', 'Escape', 'Delete', 'Home', 'End',
  'PageUp', 'PageDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'
]);

export default function BrowserViewer({ session, onClose, onUrlChange }) {
  const canvasRef = useRef(null);
  const wsRef = useRef(null);
  const pressedRef = useRef(false);
  const lastPointRef = useRef({ nx: 0.5, ny: 0.5 });
  const onUrlChangeRef = useRef(onUrlChange);
  onUrlChangeRef.current = onUrlChange;
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState('Connecting…');
  const [error, setError] = useState('');
  const [urlInput, setUrlInput] = useState(session?.url || '');
  const [stopping, setStopping] = useState(false);

  const send = useCallback(message => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }, []);

  useEffect(() => {
    let disposed = false;
    let socket;

    function drawFrame(message) {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const image = new Image();
      image.onload = () => {
        if (canvas.width !== image.width) canvas.width = image.width;
        if (canvas.height !== image.height) canvas.height = image.height;
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0, image.width, image.height);
      };
      image.src = `data:image/jpeg;base64,${message.data}`;
    }

    (async () => {
      const token = await authToken();
      const params = new URLSearchParams({ session: session.id });
      if (token) params.set('token', token);
      socket = new WebSocket(websocketUrl(`/api/browser/ws?${params.toString()}`));
      wsRef.current = socket;
      socket.onopen = () => {
        if (disposed) return;
        setConnected(true);
        setStatus('Live');
      };
      socket.onclose = () => {
        if (disposed) return;
        setConnected(false);
        setStatus('Disconnected');
      };
      socket.onerror = () => {
        if (!disposed) setError('Live view connection failed. Is the backend running?');
      };
      socket.onmessage = event => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.type === 'frame') drawFrame(message);
        else if (message.type === 'url') {
          setUrlInput(message.url || '');
          onUrlChangeRef.current?.(message.url || '');
        }
        else if (message.type === 'hello' && message.session?.url) {
          setUrlInput(message.session.url);
          onUrlChangeRef.current?.(message.session.url);
        }
        else if (message.type === 'closed') { setStatus('Browser closed'); setConnected(false); }
        else if (message.type === 'error') setError(message.message);
      };
    })();

    return () => {
      disposed = true;
      try { socket?.close(); } catch { /* ignore */ }
      wsRef.current = null;
    };
  }, [session.id]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    function onWheel(event) {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      send({
        type: 'mouse',
        event: 'wheel',
        nx: (event.clientX - rect.left) / rect.width,
        ny: (event.clientY - rect.top) / rect.height,
        deltaX: event.deltaX,
        deltaY: event.deltaY
      });
    }
    function onWindowMouseUp() {
      if (!pressedRef.current) return;
      pressedRef.current = false;
      const { nx, ny } = lastPointRef.current;
      send({ type: 'mouse', event: 'up', button: 0, clickCount: 1, nx, ny });
    }

    canvas.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('mouseup', onWindowMouseUp);
    return () => {
      canvas.removeEventListener('wheel', onWheel);
      window.removeEventListener('mouseup', onWindowMouseUp);
    };
  }, [send]);

  function point(event) {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      nx: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      ny: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
    };
  }

  function handleMouseDown(event) {
    event.preventDefault();
    canvasRef.current?.focus();
    pressedRef.current = true;
    const position = point(event);
    lastPointRef.current = position;
    send({ type: 'mouse', event: 'down', button: event.button, clickCount: event.detail || 1, ...position });
  }

  function handleMouseUp(event) {
    pressedRef.current = false;
    const position = point(event);
    lastPointRef.current = position;
    send({ type: 'mouse', event: 'up', button: event.button, clickCount: event.detail || 1, ...position });
  }

  function handleMouseMove(event) {
    const position = point(event);
    lastPointRef.current = position;
    send({ type: 'mouse', event: 'move', ...position });
  }

  function handleKeyDown(event) {
    const combo = event.ctrlKey || event.metaKey || event.altKey;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
      event.preventDefault();
      navigator.clipboard?.readText?.()
        .then(text => { if (text) send({ type: 'text', text }); })
        .catch(() => {});
      return;
    }
    if (combo || SPECIAL_KEYS.has(event.key)) {
      event.preventDefault();
      send({
        type: 'key',
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey
      });
      return;
    }
    if (event.key.length === 1) {
      event.preventDefault();
      send({ type: 'text', text: event.key });
    }
  }

  function handlePaste(event) {
    const text = event.clipboardData?.getData('text');
    if (!text) return;
    event.preventDefault();
    send({ type: 'text', text });
  }

  function navigate(target) {
    send({ type: 'navigate', url: target });
    setUrlInput(target);
  }

  async function stopBrowser() {
    setStopping(true);
    try {
      await api(`/api/browser/sessions/${encodeURIComponent(session.id)}/stop`, { method: 'POST' });
    } catch (stopError) {
      setError(stopError.message);
    } finally {
      setStopping(false);
      onClose?.();
    }
  }

  return <div className="browser-viewer">
    <div className="browser-toolbar">
      <button className="secondary-button" type="button" title="Back" onClick={() => send({ type: 'back' })}>←</button>
      <button className="secondary-button" type="button" title="Forward" onClick={() => send({ type: 'forward' })}>→</button>
      <button className="secondary-button" type="button" title="Reload" onClick={() => send({ type: 'reload' })}>⟳</button>
      <form className="browser-address" onSubmit={event => { event.preventDefault(); navigate(urlInput); }}>
        <input value={urlInput} onChange={event => setUrlInput(event.target.value)} placeholder="https://accounts.google.com" spellCheck={false} />
        <button type="submit">Go</button>
      </form>
      <span className={`browser-status ${connected ? 'ok' : 'bad'}`}>{status}</span>
      <button className="secondary-button" type="button" onClick={stopBrowser} disabled={stopping}>
        {stopping ? 'Stopping…' : 'Stop browser'}
      </button>
    </div>
    <div className="browser-quicklinks">
      {QUICK_LINKS.map(([label, target]) => (
        <button className="secondary-button" type="button" key={label} onClick={() => navigate(target)}>{label}</button>
      ))}
    </div>
    {error && <p className="error">{error}</p>}
    <canvas
      ref={canvasRef}
      className="browser-canvas"
      tabIndex={0}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      onMouseMove={handleMouseMove}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
    />
    <p className="browser-hint">
      Click the screen, then type. Logins and cookies are kept in this profile so the same Google/Gmail
      account can be reused for other sites.
    </p>
  </div>;
}
