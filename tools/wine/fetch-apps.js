#!/usr/bin/env node
// Fill a data root with catalog programs the way app.wine@full caches them
// (lib/_wine_apps.js: wine/apps/<id>/<guest path, lower case>, .installed,
// wine/fonts/, wine/icons/<id>.png), for host-runner tests and device seeding.
// Same URLs and checks as the app (size, and the catalog's sha256: a file
// that does not match is not written, and the run fails); files are reused
// from the generator's cache (build/wine/cache/site-v<N>/files/) when it has
// them. A file already in the data root is hashed too, and replaced when it
// does not match.
//
//   node tools/wine/fetch-apps.js [--data build/wine/data] [--max-mb 30] [id ...]
//
// No ids: every catalog program without a known blocker and under --max-mb.
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const Catalog = require(path.join(ROOT, 'vibe/android/eink/minimal_phone/lib/_wine_catalog.js'));
const CACHE = path.join(ROOT, 'build/wine/cache/site-v' + Catalog.version, 'files');

const args = process.argv.slice(2);
let data = path.join(ROOT, 'build/wine/data'), maxMb = 30;
const ids = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--data') data = path.resolve(args[++i]);
  else if (args[i] === '--max-mb') maxMb = +args[++i];
  else ids.push(args[i]);
}
const wine = path.join(data, 'wine');
const localOf = (a, p) => path.join(wine, 'apps', a.id, p.replace(/^[A-Za-z]:\\/, '').replace(/\\/g, '/').toLowerCase());
const url = u => Catalog.base + u.split('/').map(encodeURIComponent).join('/');
const partName = (n, j) => n + '.part' + String(j).padStart(3, '0');

async function bytesOf(u) {
  const c = path.join(CACHE, u);
  if (fs.existsSync(c)) return fs.readFileSync(c);
  const res = await fetch(url(u));
  if (!res.ok) throw new Error(`GET ${u}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
async function put(u, dst, n, parts, h) {
  // .html is served with the site's Open Graph tags spliced in (see
  // lib/_wine_apps.js sizeOk), so its size never matches the catalog.
  const sizeOk = size => n == null || size === n || /\.html?$/i.test(dst);
  if (fs.existsSync(dst) && sizeOk(fs.statSync(dst).size) && (!h || sha(fs.readFileSync(dst)) === h)) return;
  let buf;
  if (parts) {
    const bufs = [];
    for (let j = 0; j < parts; j++) bufs.push(await bytesOf(partName(u, j)));
    buf = Buffer.concat(bufs);
  } else buf = await bytesOf(u);
  if (!sizeOk(buf.length)) throw new Error(`${u}: ${buf.length} bytes, catalog says ${n}`);
  if (h && sha(buf) !== h) throw new Error(`${u}: sha256 ${sha(buf)}, catalog says ${h}`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, buf);
}

async function main() {
  for (const f of Catalog.fonts) await put(f.u, path.join(wine, 'fonts', f.p), f.n, 0, f.h);
  // every icon, so a test run's desktop never goes to the network for one
  for (const a of Catalog.apps) if (a.icon) await put(a.icon, path.join(wine, 'icons', a.id + '.png'), null, 0, a.ih).catch(() => {});
  const want = Catalog.apps.filter(a => ids.length ? ids.includes(a.id)
    : a.files && !a.why && a.bytes <= maxMb * 1048576);
  for (const a of want) {
    if (!a.files) { console.log(`${a.id}: nothing to fetch (${a.why})`); continue; }
    for (const f of a.files) await put(f.u, localOf(a, f.p), f.n, f.k, f.h);
    // the marker lib/_wine_apps.js writes after a checked download
    fs.writeFileSync(path.join(wine, 'apps', a.id, '.installed'), Catalog.version + ' sha256');
    console.log(`${a.id}: ${(a.bytes / 1048576).toFixed(1)} MB`);
  }
}
main().catch(e => { console.error(e.message); process.exit(1); });
