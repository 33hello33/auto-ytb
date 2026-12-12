import { existsSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { supabase, getLocalUser } from './supabase.js';
import { startSocksBridge } from './proxyBridge.js';

const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profilesRoot = join(backendRoot, '.browser-profiles');

const executableCandidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
];

export function chromeExecutable() {
  for (const candidate of executableCandidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function headlessEnabled() {
  const raw = process.env.BROWSER_HEADLESS;
  if (raw !== undefined && raw !== '') return !/^(0|false|no)$/i.test(raw);
  // Google sign-in rejects plain headless Chrome more often; use a real window on desktop OSes.
  if (process.platform === 'win32' || process.platform === 'darwin') return false;
  return !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

export function browserStatus() {
  const executablePath = chromeExecutable();
  return {
    available: Boolean(executablePath),
    executablePath,
    headless: headlessEnabled(),
    profilesRoot
  };
}

function safeSegment(value) {
  const segment = String(value ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
  return segment || 'profile';
}

const sessions = new Map();

function publicSession(session) {
  return {
    id: session.id,
    kind: session.kind,
    profileKey: session.profileKey,
    url: session.url,
    proxyId: session.proxyId,
    startedAt: session.startedAt,
    viewport: { width: session.width, height: session.height }
  };
}

function broadcast(session, payload) {
  const message = JSON.stringify(payload);
  for (const client of session.clients) {
    if (client.readyState === 1 && client.bufferedAmount < 4 * 1024 * 1024) {
      client.send(message);
    }
  }
}

export function listBrowserSessions(userId) {
  return [...sessions.values()]
    .filter(session => session.userId === userId)
    .map(publicSession);
}

export function getBrowserSession(id) {
  return sessions.get(String(id)) || null;
}

export async function startBrowserSession({ userId, profileKey, startUrl, kind, proxy }) {
  const executablePath = chromeExecutable();
  if (!executablePath) {
    throw new Error('No Chrome/Chromium executable found. Install Chrome or set CHROME_PATH in backend/.env.');
  }
  const key = safeSegment(profileKey);
  const existing = [...sessions.values()].find(
    session => session.userId === userId && session.profileKey === key
  );
  if (existing) return publicSession(existing);

  const userDataDir = join(profilesRoot, safeSegment(userId), key);
  mkdirSync(userDataDir, { recursive: true });

  const args = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=Translate,OptimizationHints,MediaRouter',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--window-size=1280,800'
  ];
  let bridge = null;
  if (proxy?.url) {
    const parsed = new URL(proxy.url);
    const scheme = parsed.protocol.replace(':', '');
    if (scheme === 'socks5') {
      bridge = await startSocksBridge({
        host: parsed.hostname,
        port: Number(parsed.port),
        username: proxy.username,
        password: proxy.password
      });
      args.push(`--proxy-server=http://127.0.0.1:${bridge.port}`);
    } else {
      args.push(`--proxy-server=${scheme}://${parsed.hostname}:${parsed.port}`);
    }
    args.push('--proxy-bypass-list=<-loopback>');
  }

  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath,
      headless: headlessEnabled(),
      userDataDir,
      args,
      defaultViewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      ignoreDefaultArgs: ['--enable-automation']
    });
  } catch (error) {
    await bridge?.close();
    throw new Error(
      `Could not launch Chrome (${error.message}). Close any Chrome window using this profile folder and try again.`
    );
  }

  const pages = await browser.pages();
  const page = pages[0] || await browser.newPage();

  if (proxy?.username && !bridge) {
    try {
      await page.authenticate({ username: proxy.username, password: proxy.password });
    } catch (error) {
      await browser.close().catch(() => {});
      await bridge?.close();
      throw new Error(`Could not apply proxy credentials: ${error.message}`);
    }
  }

  // Present a normal Chrome user agent instead of HeadlessChrome.
  const userAgent = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
  await page.setUserAgent(userAgent);
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  }).catch(() => {});

  const session = {
    id: `b${randomUUID()}`,
    userId,
    kind: kind || 'google',
    profileKey: key,
    proxyId: proxy?.id || null,
    browser,
    bridge,
    page,
    cdp: null,
    clients: new Set(),
    mouseButtons: 0,
    startedAt: new Date().toISOString(),
    url: page.url(),
    width: 1280,
    height: 800,
    closed: false
  };
  sessions.set(session.id, session);

  const cdp = await page.createCDPSession();
  session.cdp = cdp;
  try {
    await cdp.send('Page.enable');
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 70,
      maxWidth: 1280,
      maxHeight: 800,
      everyNthFrame: 1
    });
  } catch (error) {
    await closeSession(session);
    throw error;
  }

  cdp.on('Page.screencastFrame', frame => {
    session.width = frame.metadata?.deviceWidth || session.width;
    session.height = frame.metadata?.deviceHeight || session.height;
    broadcast(session, {
      type: 'frame',
      data: frame.data,
      width: session.width,
      height: session.height
    });
    cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
  });

  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) {
      session.url = frame.url();
      broadcast(session, { type: 'url', url: session.url });
    }
  });

  browser.on('disconnected', () => {
    cleanupSession(session, 'closed');
  });

  page.bringToFront().catch(() => {});

  const target = startUrl || 'https://accounts.google.com/';
  page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});

  return publicSession(session);
}

export async function stopBrowserSession(id, userId) {
  const session = sessions.get(String(id));
  if (!session || session.userId !== userId) return false;
  await closeSession(session);
  return true;
}

async function closeSession(session) {
  if (session.closed) return;
  session.closed = true;
  sessions.delete(session.id);
  broadcast(session, { type: 'closed' });
  for (const client of session.clients) {
    try { client.close(); } catch { /* ignore */ }
  }
  session.clients.clear();
  try {
    await Promise.race([
      session.browser.close(),
      new Promise(resolvePromise => setTimeout(resolvePromise, 5000))
    ]);
  } catch { /* ignore */ }
  try {
    await session.bridge?.close();
  } catch { /* ignore */ }
}

function cleanupSession(session, reason) {
  if (session.closed) return;
  session.closed = true;
  sessions.delete(session.id);
  broadcast(session, { type: 'closed', reason });
  for (const client of session.clients) {
    try { client.close(); } catch { /* ignore */ }
  }
  session.clients.clear();
  session.bridge?.close().catch(() => {});
}

const SPECIAL_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 }
};

function virtualKeyFor(code) {
  if (/^Key[A-Z]$/.test(code || '')) return code.charCodeAt(3);
  if (/^Digit[0-9]$/.test(code || '')) return code.charCodeAt(5);
  return 0;
}

function clamp01(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(1, Math.max(0, number));
}

const MOUSE_BUTTONS = { 0: 'left', 1: 'middle', 2: 'right' };

async function dispatchKey(session, msg) {
  const modifiers = (msg.altKey ? 1 : 0) | (msg.ctrlKey ? 2 : 0) | (msg.metaKey ? 4 : 0) | (msg.shiftKey ? 8 : 0);
  const special = SPECIAL_KEYS[msg.key];
  if (special) {
    const base = {
      key: special.key,
      code: special.code,
      windowsVirtualKeyCode: special.vk,
      nativeVirtualKeyCode: special.vk,
      modifiers
    };
    await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    return;
  }
  if (!msg.key) return;
  const vk = virtualKeyFor(msg.code);
  const base = {
    key: msg.key,
    code: msg.code || '',
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers
  };
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

export async function handleBrowserMessage(session, raw) {
  if (!session || session.closed) return;
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  const { cdp, page } = session;

  if (msg.type === 'mouse') {
    const x = Math.round(clamp01(msg.nx) * session.width);
    const y = Math.round(clamp01(msg.ny) * session.height);
    const button = MOUSE_BUTTONS[msg.button] || 'left';
    const clickCount = Math.min(3, Math.max(1, Number(msg.clickCount) || 1));
    if (msg.event === 'move') {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x, y, button: 'none', buttons: session.mouseButtons || 0
      });
    } else if (msg.event === 'down') {
      session.mouseButtons = msg.button === 2 ? 2 : msg.button === 1 ? 4 : 1;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount, buttons: session.mouseButtons });
    } else if (msg.event === 'up') {
      session.mouseButtons = 0;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount, buttons: 0 });
    } else if (msg.event === 'wheel') {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: Number(msg.deltaX) || 0,
        deltaY: Number(msg.deltaY) || 0
      });
    }
    return;
  }

  if (msg.type === 'text' && typeof msg.text === 'string' && msg.text) {
    await cdp.send('Input.insertText', { text: msg.text });
    return;
  }

  if (msg.type === 'key') {
    await dispatchKey(session, msg);
    return;
  }

  if (msg.type === 'navigate') {
    let target = String(msg.url || '').trim();
    if (!target) return;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
      target = target.includes('.') && !target.includes(' ')
        ? `https://${target}`
        : `https://www.google.com/search?q=${encodeURIComponent(target)}`;
    }
    page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    return;
  }

  if (msg.type === 'back') {
    page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    return;
  }

  if (msg.type === 'forward') {
    page.goForward({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    return;
  }

  if (msg.type === 'reload') {
    page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    return;
  }

  if (msg.type === 'resize') {
    const width = Math.max(320, Math.min(1920, Number(msg.width) || session.width));
    const height = Math.max(240, Math.min(1200, Number(msg.height) || session.height));
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    session.width = width;
    session.height = height;
  }
}

async function resolveWsUser(token) {
  if (token) {
    try {
      const { data, error } = await supabase.auth.getUser(token);
      if (!error && data?.user) return data.user;
    } catch { /* fall through to local auth */ }
  }
  return getLocalUser();
}

export function attachBrowserWebSocket(server) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    let url;
    try {
      url = new URL(request.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/api/browser/ws') {
      socket.destroy();
      return;
    }
    const origin = request.headers.origin;
    const loopbackOrigin = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
    if (origin && origin !== config.frontendUrl && !loopbackOrigin.test(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    resolveWsUser(url.searchParams.get('token'))
      .then(user => {
        const session = sessions.get(String(url.searchParams.get('session') || ''));
        if (!user) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        if (!session || session.userId !== user.id) {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(request, socket, head, ws => {
          session.clients.add(ws);
          ws.send(JSON.stringify({ type: 'hello', session: publicSession(session) }));
          session.page
            .screenshot({ type: 'jpeg', quality: 70 })
            .then(buffer => {
              if (ws.readyState !== 1) return;
              ws.send(JSON.stringify({
                type: 'frame',
                data: Buffer.from(buffer).toString('base64'),
                width: session.width,
                height: session.height
              }));
            })
            .catch(() => {});
          ws.on('message', data => {
            handleBrowserMessage(session, data).catch(error => {
              try {
                ws.send(JSON.stringify({ type: 'error', message: error.message }));
              } catch { /* ignore */ }
            });
          });
          ws.on('close', () => session.clients.delete(ws));
          ws.on('error', () => session.clients.delete(ws));
        });
      })
      .catch(() => socket.destroy());
  });
  return wss;
}
