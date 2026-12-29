import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteerCore from 'puppeteer-core';
import { addExtra } from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from './config.js';
import { supabase, getLocalUser } from './supabase.js';
import { startSocksBridge } from './proxyBridge.js';

const stealthPlugin = StealthPlugin();
// Keep Chrome's real user agent: the override evasion can advertise a newer version than the installed browser.
stealthPlugin.enabledEvasions.delete('user-agent-override');
const puppeteer = addExtra(puppeteerCore);
puppeteer.use(stealthPlugin);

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

// Align the browser clock with the proxy location so the profile's timezone does not contradict its IP.
const PROXY_TIMEZONES = {
  AE: 'Asia/Dubai', AR: 'America/Argentina/Buenos_Aires', AT: 'Europe/Vienna', AU: 'Australia/Sydney',
  BD: 'Asia/Dhaka', BE: 'Europe/Brussels', BG: 'Europe/Sofia', BR: 'America/Sao_Paulo', CA: 'America/Toronto',
  CH: 'Europe/Zurich', CL: 'America/Santiago', CN: 'Asia/Shanghai', CO: 'America/Bogota', CZ: 'Europe/Prague',
  DE: 'Europe/Berlin', DK: 'Europe/Copenhagen', EC: 'America/Guayaquil', EG: 'Africa/Cairo', ES: 'Europe/Madrid',
  FI: 'Europe/Helsinki', FR: 'Europe/Paris', GB: 'Europe/London', GR: 'Europe/Athens', HK: 'Asia/Hong_Kong',
  HU: 'Europe/Budapest', ID: 'Asia/Jakarta', IE: 'Europe/Dublin', IL: 'Asia/Jerusalem', IN: 'Asia/Kolkata',
  IT: 'Europe/Rome', JP: 'Asia/Tokyo', KH: 'Asia/Phnom_Penh', KR: 'Asia/Seoul', LK: 'Asia/Colombo',
  MM: 'Asia/Yangon', MX: 'America/Mexico_City', MY: 'Asia/Kuala_Lumpur', NG: 'Africa/Lagos', NL: 'Europe/Amsterdam',
  NO: 'Europe/Oslo', NP: 'Asia/Kathmandu', NZ: 'Pacific/Auckland', PE: 'America/Lima', PH: 'Asia/Manila',
  PK: 'Asia/Karachi', PL: 'Europe/Warsaw', PT: 'Europe/Lisbon', RO: 'Europe/Bucharest', RU: 'Europe/Moscow',
  SA: 'Asia/Riyadh', SE: 'Europe/Stockholm', SG: 'Asia/Singapore', TH: 'Asia/Bangkok', TR: 'Europe/Istanbul',
  TW: 'Asia/Taipei', UA: 'Europe/Kyiv', US: 'America/New_York', UY: 'America/Montevideo', VE: 'America/Caracas',
  VN: 'Asia/Ho_Chi_Minh', ZA: 'Africa/Johannesburg'
};

function timezoneForCountry(country) {
  return PROXY_TIMEZONES[String(country || '').trim().toUpperCase()] || null;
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

function freeLocalPort() {
  return new Promise((resolvePort, rejectPromise) => {
    const probe = createServer();
    probe.once('error', rejectPromise);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function waitForDevtools(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = new Error(`Chrome did not open its debugging port ${port}`);
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return response.json();
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250));
  }
  throw lastError;
}

// A Chrome window outlives a backend restart, so remember its DevTools port and re-attach
// instead of failing to launch a second instance on the same profile folder.
function readDevtoolsPort(portFile) {
  try {
    return Number(readFileSync(portFile, 'utf8').trim()) || null;
  } catch {
    return null;
  }
}

async function adoptBrowser(port, defaultViewport) {
  if (!port) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!response.ok) return null;
    const version = await response.json();
    if (!/Chrome\//.test(version['User-Agent'] || '')) return null;
    const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport });
    if ((await browser.pages()).length > 0) return browser;
    browser.disconnect();
    return null;
  } catch {
    return null;
  }
}

// Closing an attached browser over CDP works even when this process did not spawn it.
function closeChromeByPort(port) {
  if (!port) return Promise.resolve();
  return new Promise(resolvePromise => {
    let socket = null;
    let settled = false;
    let watchdog = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      try { socket?.terminate(); } catch { /* ignore */ }
      resolvePromise();
    };
    watchdog = setTimeout(finish, 5000);
    fetch(`http://127.0.0.1:${port}/json/version`)
      .then(response => (response.ok ? response.json() : null))
      .then(version => {
        if (!version?.webSocketDebuggerUrl) return finish();
        socket = new WebSocket(version.webSocketDebuggerUrl);
        socket.once('open', () => {
          socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
          setTimeout(finish, 300);
        });
        socket.once('error', finish);
      })
      .catch(finish);
  });
}

async function waitForChromeExit(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (!response.ok) return;
    } catch {
      return;
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250));
  }
}

function stopChrome(chrome) {
  if (!chrome?.pid || chrome.exitCode !== null || chrome.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => {});
    } else {
      chrome.kill('SIGKILL');
    }
  } catch { /* ignore */ }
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

const plainBrowsers = new Map();

export async function openPlainBrowser({ userId, profileKey, startUrl, proxy }) {
  const executablePath = chromeExecutable();
  if (!executablePath) {
    throw new Error('No Chrome/Chromium executable found. Install Chrome or set CHROME_PATH in backend/.env.');
  }
  const key = safeSegment(profileKey);
  if ([...sessions.values()].some(session => session.userId === userId && session.profileKey === key && !session.closed)) {
    throw new Error('Close the live browser session for this profile before opening normal Chrome.');
  }
  const mapKey = `${userId}:${key}`;
  const running = plainBrowsers.get(mapKey);
  if (running && running.child.exitCode === null) {
    throw new Error('Normal Chrome is already open for this profile.');
  }
  const userDataDir = join(profilesRoot, safeSegment(userId), key);
  mkdirSync(userDataDir, { recursive: true });

  const locale = localeForCountry(proxy?.country);
  const timezone = timezoneForCountry(proxy?.country);
  const args = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--disable-quic',
    '--no-pings',
    '--disable-sync',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,800'
  ];
  if (locale) {
    const language = locale.split('-')[0];
    args.push(`--lang=${locale}`, `--accept-lang=${locale},${language}`);
  }
  let bridge = null;
  try {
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
      } else if (proxy.username) {
        throw new Error('Normal Chrome mode supports authenticated SOCKS5 proxies only. Edit the proxy to use an unauthenticated HTTP/HTTPS proxy or use SOCKS5.');
      } else {
        args.push(`--proxy-server=${scheme}://${parsed.hostname}:${parsed.port}`);
      }
      args.push(
        '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--webrtc-ip-handling-policy=disable_non_proxied_udp'
      );
    }

    // Timezone is OS-level in plain Chrome, so a silent local CDP connection applies the
    // proxy country's timezone (and keeps it applied to newly opened tabs). No live view
    // or automation switches are used, so navigator.webdriver stays false and the window
    // remains a regular Chrome window.
    const debugPort = timezone ? await freeLocalPort() : null;
    if (debugPort) args.push(`--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*');
    rmSync(join(userDataDir, 'devtools-port'), { force: true });
    args.push(startUrl || 'https://accounts.google.com/');

    const child = spawn(executablePath, args, {
      stdio: 'ignore',
      detached: true,
      env: timezone && process.platform !== 'win32'
        ? { ...process.env, TZ: timezone }
        : process.env
    });
    child.unref();
    const entry = { child, bridge, browser: null, startedAt: new Date().toISOString() };
    plainBrowsers.set(mapKey, entry);
    const cleanup = () => {
      if (plainBrowsers.get(mapKey) === entry) plainBrowsers.delete(mapKey);
      try { entry.browser?.disconnect(); } catch { /* ignore */ }
      entry.browser = null;
      bridge?.close().catch(() => {});
    };
    child.once('exit', cleanup);
    child.once('error', cleanup);

    if (debugPort) {
      try {
        await waitForDevtools(debugPort, 30000);
        const browser = await puppeteer.connect({
          browserURL: `http://127.0.0.1:${debugPort}`,
          defaultViewport: null
        });
        entry.browser = browser;
        const applyTimezone = async page => {
          try { await page.emulateTimezone(timezone); } catch { /* ignore */ }
        };
        for (const page of await browser.pages().catch(() => [])) await applyTimezone(page);
        browser.on('targetcreated', target => {
          if (target.type() !== 'page') return;
          target.page().then(applyTimezone).catch(() => {});
        });
        browser.on('disconnected', () => {
          if (entry.browser === browser) entry.browser = null;
        });
      } catch (error) {
        cleanup();
        stopChrome(child);
        throw new Error(`Could not start Chrome for this profile (${error.message}). Close any Chrome window using this profile folder and try again.`);
      }
    }

    return {
      started: true,
      profileKey: key,
      pid: child.pid,
      startedAt: entry.startedAt,
      locale: locale || null,
      timezone: timezone || null
    };
  } catch (error) {
    await bridge?.close().catch(() => {});
    throw error;
  }
}

function localeForCountry(country) {
  const region = String(country || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(region)) return null;
  try {
    const language = new Intl.Locale(`und-${region}`).maximize().language;
    return `${language}-${region}`;
  } catch {
    return null;
  }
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
  const plain = plainBrowsers.get(`${userId}:${key}`);
  if (plain && plain.child.exitCode === null) {
    throw new Error('Normal Chrome is already open for this profile. Close that Chrome window before using the live Chromium viewer.');
  }

  const userDataDir = join(profilesRoot, safeSegment(userId), key);
  mkdirSync(userDataDir, { recursive: true });

  const args = [
    '--no-first-run',
    '--no-default-browser-check',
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
    // Do not add --host-resolver-rules: Chrome shows an "unsupported command-line flag"
    // infobar for it, and DNS is already resolved at the proxy (CONNECT hostnames for
    // HTTP(S) proxies, remote SOCKS5 resolution in the local bridge).
    args.push(
      // Keep the app's local OAuth callback (and frontend) direct; a remote proxy cannot reach localhost.
      '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
      // Stop WebRTC from sending traffic around the proxy.
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp'
    );
  }

  const defaultViewport = { width: 1280, height: 800, deviceScaleFactor: 1 };
  const portFile = join(userDataDir, 'devtools-port');
  let chrome = null;
  const savedPort = readDevtoolsPort(portFile);
  let browser = await adoptBrowser(savedPort, defaultViewport);
  let debugPort = browser ? savedPort : null;
  let adopted = Boolean(browser);

  if (adopted && proxy?.url && new URL(proxy.url).protocol === 'socks5:') {
    // The local SOCKS bridge died with the previous backend process, so this window can no
    // longer reach the network. Cookies are kept in the profile, so relaunch instead.
    await closeChromeByPort(debugPort);
    try { browser.disconnect(); } catch { /* ignore */ }
    await waitForChromeExit(debugPort);
    await new Promise(resolvePromise => setTimeout(resolvePromise, 500));
    browser = null;
    adopted = false;
  }

  if (!browser) {
    rmSync(portFile, { force: true });
    debugPort = await freeLocalPort();
    const launchArgs = [
      ...args,
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${debugPort}`,
      '--remote-allow-origins=*'
    ];
    if (headlessEnabled()) launchArgs.push('--headless=new');

    // Launch Chrome directly and attach over CDP instead of using puppeteer.launch().
    // Chrome started by an automation launcher advertises automation switches, and Google
    // rejects the sign-in with "This browser or app may not be secure". A plain launch keeps
    // the window identical to a normal Chrome while the app still drives and streams it.
    try {
      chrome = spawn(executablePath, launchArgs, { stdio: 'ignore' });
      chrome.on('error', () => {});
      writeFileSync(portFile, String(debugPort));
      await waitForDevtools(debugPort, 30000);
      browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${debugPort}`, defaultViewport });
    } catch (error) {
      stopChrome(chrome);
      rmSync(portFile, { force: true });
      await bridge?.close();
      throw new Error(
        `Could not launch Chrome (${error.message}). Close any Chrome window using this profile folder and try again.`
      );
    }
  }

  const pages = await browser.pages();
  const page = pages[0] || await browser.newPage();
  if (!adopted && headlessEnabled()) await page.setViewport(defaultViewport).catch(() => {});

  if (proxy?.username && !bridge) {
    try {
      await page.authenticate({ username: proxy.username, password: proxy.password });
    } catch (error) {
      await browser.close().catch(() => {});
      stopChrome(chrome);
      await closeChromeByPort(debugPort);
      rmSync(portFile, { force: true });
      await bridge?.close();
      throw new Error(`Could not apply proxy credentials: ${error.message}`);
    }
  }

  // Headed Chrome keeps its native user agent; only headless builds need the HeadlessChrome marker removed.
  const browserUserAgent = await browser.userAgent();
  if (browserUserAgent.includes('HeadlessChrome')) {
    await page.setUserAgent(browserUserAgent.replace('HeadlessChrome', 'Chrome')).catch(() => {});
  }

  const timezone = timezoneForCountry(proxy?.country);
  if (timezone) await page.emulateTimezone(timezone).catch(() => {});
  const locale = localeForCountry(proxy?.country);
  if (locale) {
    await page.setExtraHTTPHeaders({ 'Accept-Language': `${locale},${locale.split('-')[0]};q=0.9` }).catch(() => {});
  }

  const session = {
    id: `b${randomUUID()}`,
    userId,
    kind: kind || 'google',
    profileKey: key,
    proxyId: proxy?.id || null,
    browser,
    chrome,
    bridge,
    debugPort,
    portFile,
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
    if (locale) await cdp.send('Emulation.setLocaleOverride', { locale }).catch(() => {});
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

  // A re-attached window is kept on whatever page the user was last on.
  if (!adopted) {
    const target = startUrl || 'https://accounts.google.com/';
    page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }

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
  // browser.close() does not stop a browser we attached to, so close it over CDP and
  // also kill the process we spawned.
  await closeChromeByPort(session.debugPort);
  stopChrome(session.chrome);
  try { session.portFile && rmSync(session.portFile, { force: true }); } catch { /* ignore */ }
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
  stopChrome(session.chrome);
  try { session.portFile && rmSync(session.portFile, { force: true }); } catch { /* ignore */ }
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
