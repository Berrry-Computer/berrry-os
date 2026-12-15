// The catalog's sha256 check in lib/_wine_apps.js, without a runner or the
// network: a fake catalog (a file split in 3 parts, a whole file, a font)
// served from memory by a fake env.http and env.fs. A download with the
// right hashes installs; a wrong hash is refused and nothing of that file is
// kept; an install from before the check (bare-version marker) is rehashed,
// block by block, and marked, or its tampered file dropped and queued.
//
//   node tools/wine/test-catalog-hash.js      # exit 1 on any FAIL
'use strict';
const Module = require('module');
const crypto = require('crypto');
const path = require('path');
const WT = path.join(__dirname, '../..');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const rnd = n => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 2654435761 >>> 13) & 255; return b; };
const big = rnd(300001), small = rnd(777), font = rnd(1234);
const parts = [big.subarray(0, 120000), big.subarray(120000, 240000), big.subarray(240000)];
const site = { 'a/big.dat.part000': parts[0], 'a/big.dat.part001': parts[1], 'a/big.dat.part002': parts[2],
  'a/x.exe': small, 'fonts/F.fon': font };
function catalog(badBig, badSmall) {
  return { version: 1, base: 'https://site/', loadable: [],
    fonts: [{ u: 'fonts/F.fon', p: 'F.FON', n: font.length, h: sha(font) }],
    apps: [{ id: 't', label: 'T', exe: 'C:\\X.EXE', files: [
      { u: 'a/x.exe', p: 'C:\\X.EXE', n: small.length, h: badSmall ? '0'.repeat(64) : sha(small) },
      { u: 'a/big.dat', p: 'C:\\BIG.DAT', n: big.length, k: 3, h: badBig ? '1'.repeat(64) : sha(big) }] }] };
}
function load(cat, extras) {
  const orig = Module._resolveFilename;
  global.VIBE_DATA = '/d';
  global.isNetError = r => !r || !!r.error;
  global.netErrorText = () => 'net';
  const file = path.join(WT, 'os/lib/_wine_apps.js');
  delete require.cache[file];
  require.cache['/fake/_wine_catalog'] = { id: '/fake/_wine_catalog', filename: '/fake/_wine_catalog', loaded: true, exports: cat };
  require.cache['/fake/_wine_extras'] = { id: '/fake/_wine_extras', filename: '/fake/_wine_extras', loaded: true, exports: extras || { base: '', apps: [] } };
  Module._resolveFilename = function (r, ...a) {
    if (r === '_wine_extras') return '/fake/_wine_extras';
    if (r === '_wine_catalog') return '/fake/_wine_catalog';
    if (r === '_wine_licenses') return path.join(WT, 'os/lib/_wine_licenses.js');
    return orig.call(this, r, ...a);
  };
  try { return require(file); } finally { Module._resolveFilename = orig; }
}
function fakeEnv() {
  const disk = {};
  return { disk, log() {},
    fs: {
      stat: p => disk[p] ? { size: disk[p].length, isDir: false } : null,
      read: p => disk[p] ? Buffer.from(disk[p]).toString() : null,
      write: (p, s) => { disk[p] = Buffer.from(s); return true; },
      readBytes: (p, off, len) => { const b = disk[p]; if (!b) return null; return new Uint8Array(off == null ? b : b.subarray(off, off + len)); },
      writeBytes: (p, b) => { disk[p] = Buffer.from(b); return b.length; },
      unlink: p => { delete disk[p]; return true; },
    },
    http: (url, opt, cb) => { const u = url.replace(/^https:\/\/(site|extras)\//, (m, h) => h === 'extras' ? 'x:' : ''); const b = site[decodeURIComponent(u)];
      cb(b ? { status: 200, bytes: new Uint8Array(b) } : { status: 404 }); },
  };
}
let fail = 0;
function run(name, cat, expectErr) {
  const W = load(cat), env = fakeEnv(), a = W.app('t');
  let last = null;
  W.download(env, a, j => { last = j; });
  const err = last && last.err, ok = last && last.done;
  const pass = expectErr ? (err && /Checksum mismatch/.test(err) && !env.disk[expectErr]) : (ok && W.installed(env, a) &&
    sha(env.disk['wine/apps/t/big.dat']) === sha(big));
  const partsLeft = Object.keys(env.disk).filter(k => /part\d/.test(k)).length;
  console.log((pass ? 'PASS ' : 'FAIL ') + name + ': ' + (err || 'done') + ', parts left ' + partsLeft +
    ', files ' + Object.keys(env.disk).sort().join(' '));
  if (!pass) fail++;
}
run('good hashes', catalog(false, false));
run('bad split-file hash', catalog(true, false), 'wine/apps/t/big.dat');
run('bad whole-file hash', catalog(false, true), 'wine/apps/t/x.exe');
// Verify an old install (marker without " sha256") with a multi-block file.
{
  const huge = rnd(9 * 1048576 + 13);
  const cat = catalog(false, false);
  cat.apps[0].files = [{ u: 'a/h.dat', p: 'C:\\H.DAT', n: huge.length, h: sha(huge) }];
  const W = load(cat), env = fakeEnv(), a = W.app('t');
  env.disk['wine/fonts/F.FON'] = font; env.disk['wine/apps/t/h.dat'] = huge; env.disk['wine/apps/t/.installed'] = Buffer.from('1');
  const p = W.plan(env, a);
  const ok1 = p.queue.length === 0 && W.installed(env, a);
  env.disk['wine/apps/t/.installed'] = Buffer.from('1'); huge[5] ^= 1;
  const W2 = load(cat); const p2 = W2.plan(env, a);
  const ok2 = p2.queue.length === 1 && !env.disk['wine/apps/t/h.dat'];
  console.log((ok1 && ok2 ? 'PASS' : 'FAIL') + ' old install rechecked: intact -> marked (' + ok1 + '), tampered -> dropped + queued (' + ok2 + ')');
  if (!(ok1 && ok2)) fail++;
}
// A store game (lib/_wine_extras.js): fetched from its own base, hashed the
// same way, marked with its own version, and offered only when a base is known.
{
  const e = bad => ({ base: 'https://extras/', apps: [{ id: 'g', label: 'G', exe: 'C:\\G.EXE', v: 'abc',
    files: [{ u: 'g.exe', p: 'C:\\G.EXE', n: small.length, h: bad ? '2'.repeat(64) : sha(small) }] }] });
  site['x:g.exe'] = small;
  const W = load(catalog(false, false), e(false)), env = fakeEnv(); W.configure(env);
  let last = null; W.download(env, W.app('g'), j => { last = j; });
  const ok1 = last.done && W.installed(env, W.app('g')) && env.disk['wine/apps/g/.installed'].toString() === 'abc sha256';
  const W2 = load(catalog(false, false), e(true)), env2 = fakeEnv(); W2.configure(env2);
  W2.download(env2, W2.app('g'), j => { last = j; });
  const ok2 = /Checksum mismatch/.test(last.err) && !env2.disk['wine/apps/g/g.exe'];
  const none = e(false); none.base = '';
  const W3 = load(catalog(false, false), none), env3 = fakeEnv(); W3.configure(env3);
  const ok3 = !W3.app('g') && W3.list().length === 1;
  env3.disk['wine/extras-base.txt'] = Buffer.from('https://extras/\n'); W3.configure(env3);
  const ok4 = !!W3.app('g') && W3.list().length === 2 && W3.sourceUrl(W3.app('g')) === 'https://extras/source.html';
  const ok = ok1 && ok2 && ok3 && ok4;
  console.log((ok ? 'PASS' : 'FAIL') + ' store game: installed from its base (' + ok1 + '), bad hash refused (' + ok2 + '), hidden without a base (' + ok3 + '), extras-base.txt (' + ok4 + ')');
  if (!ok) fail++;
}
process.exit(fail ? 1 : 0);
