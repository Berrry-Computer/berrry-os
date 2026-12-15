#!/usr/bin/env node
// Zero-dependency dev server for the Berrry web host (docs/web-berrry-os.md).
//
//   node tools/web/serve.mjs [--port 8080] [--host 127.0.0.1] [--data DIR]
//   open http://127.0.0.1:8080/?spec=app.clock@full()&w=600&h=800&cadence=ink
//
// URL space (everything read-only except nothing: the web host keeps writes
// in memory, so this server never writes):
//   /                      hosts/web/index.html
//   /hosts/web/...         hosts/web/ (the host: hosts/web/host/*.js, hosts/web/conform/...)
//   /m/...                 the module root (os)
//   /fonts/...             testbed/fonts (the faces the host runner uses)
//   /tools/conform/...     tools/conform (determinism prelude, cases)
//   /__tree                JSON: every file under the module root that the
//                          engine's widget index and require() can see
//                          (dot entries skipped, data/ left out: it is read
//                          on demand through /__ls and /__stat)
//   /__ls?p=<path>         JSON [{name,size,mtime,isDir}] of /m/<path> or null
//   /__stat?p=<path>       JSON {size,mtime,isDir} or null
// --data DIR maps the module root's data/ to DIR (like the runner's
// --data-root), for fixture data.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MODULE_ROOT = path.join(ROOT, 'os');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}
const PORT = Number(arg('--port', process.env.PORT || 8080));
const HOST = arg('--host', '127.0.0.1');
const DATA_ROOT = arg('--data', null);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm', '.sf2': 'application/octet-stream',
};

// Resolve a URL path inside a root, refusing anything that escapes it.
function inside(root, rel) {
  const p = path.resolve(root, '.' + path.posix.normalize('/' + rel));
  return p === root || p.startsWith(root + path.sep) ? p : null;
}

function moduleFile(rel) {
  rel = rel.replace(/^\/+/, '');
  if (DATA_ROOT && (rel === 'data' || rel.startsWith('data/'))) {
    return inside(path.resolve(DATA_ROOT), rel.slice(4));
  }
  return inside(MODULE_ROOT, rel);
}

function mapUrl(pathname) {
  if (pathname === '/install/') return path.join(ROOT, 'install/index.html');
  if (pathname.startsWith('/install/')) return inside(path.join(ROOT, 'install'), pathname.slice(9));
  if (pathname === '/' || pathname === '/index.html') return path.join(ROOT, 'hosts/web/index.html');
  if (pathname.startsWith('/hosts/web/')) return inside(path.join(ROOT, 'hosts/web'), pathname.slice(11));
  if (pathname.startsWith('/m/')) return moduleFile(pathname.slice(3));
  if (pathname.startsWith('/fonts/')) return inside(path.join(ROOT, 'testbed/fonts'), pathname.slice(7));
  if (pathname.startsWith('/tools/conform/')) return inside(path.join(ROOT, 'tools/conform'), pathname.slice(15));
  if (pathname.startsWith('/docs/')) return inside(path.join(ROOT, 'docs'), pathname.slice(6));
  return null;
}

// The widget tree as the engine indexes it (modules.c walks the module root,
// skipping dot entries). data/ is excluded: it can be large (wine, gpushots)
// and is reached file by file.
let treeCache = null, treeStamp = 0;
function walk(dir, rel, out) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.startsWith('.')) continue;
    const r = rel ? rel + '/' + e.name : e.name;
    if (!rel && (e.name === 'data' || e.name === 'node_modules')) continue;
    if (e.isDirectory()) walk(path.join(dir, e.name), r, out);
    else if (e.isFile() || e.isSymbolicLink()) out.push(r);
  }
}
function tree() {
  const now = Date.now();
  if (!treeCache || now - treeStamp > 1500) {
    const out = [];
    walk(MODULE_ROOT, '', out);
    out.sort();
    treeCache = JSON.stringify(out);
    treeStamp = now;
  }
  return treeCache;
}

function statJson(p) {
  try {
    const s = fs.statSync(p);
    return { size: s.size, mtime: Math.floor(s.mtimeMs), isDir: s.isDirectory() };
  } catch { return null; }
}

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store',
                        'Access-Control-Allow-Origin': '*' });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  if (p === '/install') { res.writeHead(302, { Location: '/install/' + url.search }); return res.end(); }
  if (p === '/__tree') return send(res, 200, MIME['.json'], tree());
  if (p === '/__ls' || p === '/__stat') {
    const f = moduleFile(url.searchParams.get('p') || '');
    if (!f) return send(res, 200, MIME['.json'], 'null');
    if (p === '/__stat') return send(res, 200, MIME['.json'], JSON.stringify(statJson(f)));
    let names;
    try { names = fs.readdirSync(f); } catch { return send(res, 200, MIME['.json'], 'null'); }
    const out = names.filter(n => n !== '.' && n !== '..').map(n => {
      const s = statJson(path.join(f, n)) || { size: 0, mtime: 0, isDir: false };
      return { name: n, size: s.size, mtime: s.mtime, isDir: s.isDir };
    });
    return send(res, 200, MIME['.json'], JSON.stringify(out));
  }
  const file = mapUrl(p);
  if (!file) return send(res, 404, MIME['.txt'], 'not found\n');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, MIME['.txt'], 'not found\n');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
                         'Content-Length': st.size, 'Cache-Control': 'no-store',
                         'Access-Control-Allow-Origin': '*' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
});

export function start(port = PORT, host = HOST) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().then(s => {
    const a = s.address();
    console.log(`berrry web host: http://${a.address}:${a.port}/?spec=app.clock@full()&w=600&h=800&cadence=ink`);
  }, e => { console.error(e.message); process.exit(1); });
}
