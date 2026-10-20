// Localhost HTTP CONNECT proxy, run under bionic Node so outbound sockets get
// Android's per-UID fwmark tagging + working DNS. Codex (musl static binary)
// connects to 127.0.0.1 (loopback, no fwmark needed) and tunnels through this.
const net = require('net');
const http = require('http');

const PORT = parseInt(process.env.CODEX_PROXY_PORT || '8891', 10);
// Loopback by default. A dev machine can serve a USB-tethered Kindle by
// binding its USBNet address instead (tools/kindle/usbnet-proxy.sh).
const HOST = process.env.CODEX_PROXY_HOST || '127.0.0.1';

function log(...a) { if (process.env.CODEX_PROXY_DEBUG) console.error('[proxy]', ...a); }

const server = http.createServer((req, res) => {
  // Plain HTTP forward (rare; API is https -> CONNECT). Best-effort.
  try {
    const u = new URL(req.url);
    const opts = { host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers: req.headers };
    const up = http.request(opts, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', (e) => { log('http err', e.message); res.writeHead(502); res.end(); });
    req.pipe(up);
  } catch (e) { res.writeHead(400); res.end(); }
});

server.on('connect', (req, client, head) => {
  const i = req.url.lastIndexOf(':');
  const host = req.url.slice(0, i);
  const port = parseInt(req.url.slice(i + 1), 10) || 443;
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
