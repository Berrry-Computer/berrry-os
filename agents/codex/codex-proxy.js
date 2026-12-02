// Localhost HTTP CONNECT proxy, run under bionic Node so outbound sockets get
// Android's per-UID fwmark tagging + working DNS. Codex (musl static binary)
// connects to 127.0.0.1 (loopback, no fwmark needed) and tunnels through this.
//
// It has no authentication, so it only ever listens on loopback, and it only
// tunnels CONNECT to port 443 (HTTPS / WSS). Plain-HTTP forwarding is refused:
// otherwise anything that can reach the port could use it to talk to other
// loopback services (the vibe-data bridge, adb, a dev server) or any host:port.
const net = require('net');
const http = require('http');

const PORT = parseInt(process.env.CODEX_PROXY_PORT || '8891', 10);
const HOST = process.env.CODEX_PROXY_HOST || '127.0.0.1';
// The one exception to loopback-only: a dev machine serving a USB-tethered
// Kindle binds its USBNet address (hosts/kindle/usbnet-proxy.sh), a point to
// point link, and says so explicitly with CODEX_PROXY_ALLOW_USBNET=1.
const ALLOW_USBNET = process.env.CODEX_PROXY_ALLOW_USBNET === '1';
const ALLOWED_PORTS = new Set([443]);

function isLoopback(h) {
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

if (!isLoopback(HOST) && !ALLOW_USBNET) {
  console.error(`codex-proxy: refusing to listen on ${HOST}: loopback only ` +
                '(127.0.0.1 / ::1). It has no authentication.');
  process.exit(2);
}

function log(...a) { if (process.env.CODEX_PROXY_DEBUG) console.error('[proxy]', ...a); }

const server = http.createServer((req, res) => {
  log('refused plain HTTP', req.method, req.url);
  res.writeHead(405, { 'Content-Type': 'text/plain', Connection: 'close' });
  res.end('codex-proxy: only CONNECT to port 443 is supported\n');
});

server.on('connect', (req, client, head) => {
  const i = req.url.lastIndexOf(':');
  const host = i > 0 ? req.url.slice(0, i).replace(/^\[(.*)\]$/, '$1') : '';
  const portStr = i > 0 ? req.url.slice(i + 1) : '';
  const port = /^\d+$/.test(portStr) ? parseInt(portStr, 10) : 0;
  if (!host || !ALLOWED_PORTS.has(port)) {
    log('refused CONNECT', req.url);
    try { client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch {}
    return;
  }
  log('CONNECT', host, port);
  const up = net.connect(port, host, () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
  });
  up.on('error', (e) => { log('connect err', host, e.message); try { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {} });
  client.on('error', () => up.destroy());
});

server.on('clientError', (e, sock) => { try { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {} });
server.listen(PORT, HOST, () => console.error(`codex-proxy listening on ${HOST}:${PORT}`));
