import http from 'node:http';
import { SocksClient } from 'socks';

function parseHostPort(value, fallbackPort) {
  const text = String(value ?? '');
  const index = text.lastIndexOf(':');
  if (index === -1) return { host: text, port: fallbackPort };
  let host = text.slice(0, index);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const port = Number(text.slice(index + 1)) || fallbackPort;
  return { host, port };
}

// Chrome cannot authenticate to SOCKS5 proxies, so the browser talks to a local
// HTTP proxy that forwards every connection through the upstream SOCKS5 server.
export function startSocksBridge({ host, port, username, password }) {
  const sockets = new Set();
  const socksOptions = {
    proxy: { host, port, type: 5, userId: username || undefined, password: password || undefined },
    command: 'connect'
  };

  function createSocket(destination) {
    return SocksClient.createConnection({ ...socksOptions, destination });
  }

  const server = http.createServer((req, res) => {
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end('Bad proxy request');
      return;
    }
    if (target.protocol !== 'http:') {
      res.writeHead(400);
      res.end('Only http requests can use this proxy directly');
      return;
    }
    createSocket({
      host: target.hostname,
      port: Number(target.port) || 80
    }).then(({ socket }) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      const headers = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive'].includes(name)) continue;
        headers[name] = value;
      }
      const upstream = http.request({
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers,
        agent: false,
        createConnection: () => socket
      });
      upstream.on('response', upstreamRes => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      });
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end('Proxy upstream failed');
      });
      req.on('error', () => upstream.destroy());
      req.pipe(upstream);
    }).catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end('Proxy connection failed');
    });
  });

  server.on('connect', (req, clientSocket, head) => {
    clientSocket.on('error', () => {});
    const destination = parseHostPort(req.url, 443);
    sockets.add(clientSocket);
    clientSocket.on('close', () => sockets.delete(clientSocket));
    createSocket(destination).then(({ socket }) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => clientSocket.destroy());
      clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: local-socks-bridge\r\n\r\n');
      if (head?.length) socket.write(head);
      socket.pipe(clientSocket);
      clientSocket.pipe(socket);
    }).catch(() => {
      if (clientSocket.writable) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolvePromise({
        port: server.address().port,
        close: () => new Promise(resolveClose => {
          for (const socket of sockets) {
            try { socket.destroy(); } catch { /* ignore */ }
          }
          server.close(() => resolveClose());
        })
      });
    });
  });
}
