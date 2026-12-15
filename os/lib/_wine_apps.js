// berrry.wine program store: the web desktop's catalog (lib/_wine_catalog.js,
// generated from the pinned site version by tools/wine/gen-catalog.js),
// fetched on demand from that site version and cached under vibe/data/wine/.
//
//   wine/apps/<id>/<guest path, lower case>   an app's files (C:\SOL.EXE ->
//                                             wine/apps/sol/sol.exe)
//   wine/apps/<id>/.installed                 "<site version> sha256", written
//                                             last (a bare version is an
//                                             install from before the hash
//                                             check: its files are rechecked)
//   wine/fonts/<NAME>.FON                     Win98 fonts, shared
//   wine/icons/<id>.png                       desktop icons
//   wine/icons/<id>.icon                      one taken from the exe (an app
//                                             the catalog marks iconFrom:
//                                             'exe'; lib/_wine_icons.js)
//   wine/midi/GeneralUser-GS.sf2              the GM SoundFont env.midi plays
//                                             MIDI with (lib/_wine_midi.js)
//
// Only what the catalog lists is fetched, and the catalog lists only what the
// site answered 200 for, so nothing here can ask berrry.app for a file it
// does not publish. A file the site split into name.part000.. (> 20 MB) is
// fetched part by part and joined. A cached app runs without the network.
// Every file is checked against the catalog's sha256 (`h`, taken from the
// site when the catalog was generated) before it is kept: a file that does
// not match is not written (a split file's parts are deleted), and the
// download stops with "Checksum mismatch". Berrry OS ships none of these
// files; they are the site's (docs/berrry-wine.md, "Windows content").
// The SoundFont is the one file from elsewhere: its own project's pinned
// commit on GitHub, fetched in HTTP ranges (env.http holds a body of 8 MB on
// some hosts) and joined the same way; with a program known to play MIDI it
// is part of that program's download, else it is fetched when a program
// first opens a MIDI device.
//
// Store mode (docs/berrry-wine.md, "Store catalog"): a store build offers only
// the programs lib/_wine_licenses.js marks free and redistributable; the rest
// are not listed, cannot be opened by id (a link, the remote) and are never
// fetched. Staged .exe files (the user's own, wine/*.exe) are not catalog
// programs and stay available. configure(env) picks the mode, first of:
// env.params.catalog (dev: vibe-testbed --params '{"catalog":"store"}'),
// env.system.wineCatalog (a standalone app's manifest, features.wineCatalog;
// BERRRY_WINE_CATALOG on the Apple hosts), else 'full'.
var Catalog = require('_wine_catalog');
var Licenses = require('_wine_licenses');

var DIR = 'wine';
var APPS = DIR + '/apps';
var byId = {};
Catalog.apps.forEach(function (a) { byId[a.id] = a; a.license = Licenses.of(a.id).license; });
var storeApps = Catalog.apps.filter(function (a) { return Licenses.storeOk(a.id); });
var mode = 'full';
function catalogMode(env) {
  var p = env && env.params && env.params.catalog;
  var c = env && env.system && env.system.wineCatalog;
  var m = p || c;
  return m === 'store' ? 'store' : 'full';
}
function configure(env) { mode = catalogMode(env); return mode; }
function list() { return mode === 'store' ? storeApps : Catalog.apps; }
var installedMemo = {};
var INSTALLED = Catalog.version + ' sha256';
var checked = {};   // dst -> true: hashed against the catalog this session

// GeneralUser GS v2.0.3 (S. Christian Collins, GeneralUser GS License v2.0:
// free use and redistribution; NOTICE.md). 32,319,396 bytes, sha256
// 9575028c7a1f589f5770fccc8cff2734566af40cd26ed836944e9a5152688cfe.
var SOUNDFONT = {
  u: 'https://raw.githubusercontent.com/mrbumpy409/GeneralUser-GS/97049183643d5fc5a9322a69c5b09efb667c6c3a/GeneralUser-GS.sf2',
  p: DIR + '/midi/GeneralUser-GS.sf2', n: 32319396, part: 2 << 20,
  sha256: '9575028c7a1f589f5770fccc8cff2734566af40cd26ed836944e9a5152688cfe',
};
// SHA-256 (FIPS 180-4) of a Uint8Array, as hex: the SoundFont comes from a
// third-party host, so it is checked before it is kept.
var SHA_K = new Int32Array(64);
(function () {
  for (var c = 2, n = 0; n < 64; c++) {
    for (var d = 2; d * d <= c; d++) if (c % d === 0) break;
    if (d * d > c) SHA_K[n++] = (Math.pow(c, 1 / 3) % 1) * 4294967296 | 0;
  }
})();
function shaBlocks(h, u, end, w) {
  var K = SHA_K, h0 = h[0], h1 = h[1], h2 = h[2], h3 = h[3], h4 = h[4], h5 = h[5], h6 = h[6], h7 = h[7];
  for (var o = 0; o < end; o += 64) {
    var i, x, y;
    for (i = 0; i < 16; i++) w[i] = u[o + 4 * i] << 24 | u[o + 4 * i + 1] << 16 | u[o + 4 * i + 2] << 8 | u[o + 4 * i + 3];
    for (i = 16; i < 64; i++) {
      x = w[i - 15]; y = w[i - 2];
      w[i] = ((x >>> 7 | x << 25) ^ (x >>> 18 | x << 14) ^ x >>> 3) + w[i - 7] + ((y >>> 17 | y << 15) ^ (y >>> 19 | y << 13) ^ y >>> 10) + w[i - 16] | 0;
    }
    var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, k = h7;
    for (i = 0; i < 64; i++) {
      var t1 = k + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + (e & f ^ ~e & g) + K[i] + w[i] | 0;
      var t2 = ((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + (a & b ^ a & c ^ b & c) | 0;
      k = g; g = f; f = e; e = d + t1 | 0; d = c; c = b; b = a; a = t1 + t2 | 0;
    }
    h0 = h0 + a | 0; h1 = h1 + b | 0; h2 = h2 + c | 0; h3 = h3 + d | 0;
    h4 = h4 + e | 0; h5 = h5 + f | 0; h6 = h6 + g | 0; h7 = h7 + k | 0;
  }
  h[0] = h0; h[1] = h1; h[2] = h2; h[3] = h3; h[4] = h4; h[5] = h5; h[6] = h6; h[7] = h7;
}
// Hashed a part at a time as the parts land (QuickJS hashes about 3 MB a
// second on a Mac), so no single frame pays for all 32 MB.
function shaState() {
  return { h: new Int32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]),
    w: new Int32Array(64), n: 0, next: 0 };
}
function shaFinish(st, b) {   // b: the bytes after the last whole block
  var n = st.n + b.length, rest = b.length & ~63;
  shaBlocks(st.h, b, rest, st.w);
  var tail = new Uint8Array((b.length - rest) < 56 ? 64 : 128), tl = tail.length, bits = n * 8;
  tail.set(b.subarray(rest)); tail[b.length - rest] = 0x80;
  tail[tl - 5] = bits / 4294967296;
  tail[tl - 4] = bits >>> 24; tail[tl - 3] = bits >>> 16; tail[tl - 2] = bits >>> 8; tail[tl - 1] = bits;
  shaBlocks(st.h, tail, tl, st.w);
  var out = '';
  for (var i = 0; i < 8; i++) out += ('0000000' + (st.h[i] >>> 0).toString(16)).slice(-8);
  return out;
}
function sha256(b) { return shaFinish(shaState(), b); }
// A file on disk, read a block at a time (env.fs.readBytes caps a whole read
// at 16 MB; Half-Life's pak0 is 79 MB).
function sha256File(env, path, size) {
  var st = shaState(), BLK = 4 << 20, off = 0;
  for (; off + BLK < size; off += BLK) {
    var b = env.fs.readBytes(path, off, BLK);
    if (!b || b.length !== BLK) return null;
    shaBlocks(st.h, b, BLK, st.w); st.n += BLK;
  }
  var last = size > off ? env.fs.readBytes(path, off, size - off) : new Uint8Array(0);
  if (!last || last.length !== size - off) return null;
  return shaFinish(st, last);
}
// Catalog programs that play MIDI (midiOut, midiStream or the MCI sequencer).
var MIDI_APPS = { heroes2_demo: 1, pinball: 1, simcity2000_demo: 1, dxball: 1, marbles: 1, diablo_shareware: 1, rct: 1, empipe: 1 };
// Registry values a program writes as "music off" when it finds no MIDI
// device, and never turns back on by itself. Heroes II stores Music Volume 0
// when midiOutGetNumDevs is 0 (every host before env.midi) and then plays no
// music on any later run, device or not. Such a value saved by a host without
// a MIDI device is dropped once one is there, so the program detects again.
var MIDI_OFF = {
  heroes2_demo: [['HKLM\\SOFTWARE\\New World Computing\\Heroes of Might and Magic 2 Demo\\1.0', 'Music Volume']],
};

// Window sizes a program keeps in the registry and opens at: a value under
// the minimum is raised to it at launch. Heroes II with no saved size opens a
// 320x240 or 480x360 window (CW_USEDEFAULT, from the screen), which cuts its
// 640x480 picture, and saves that.
var H2_KEY = 'HKLM\\SOFTWARE\\New World Computing\\Heroes of Might and Magic 2 Demo\\1.0';
var WINDOW_MIN = {
  heroes2_demo: [[H2_KEY, 'Main Game Width', 640], [H2_KEY, 'Main Game Height', 480]],
};

function app(id) {
  var a = byId[id] || null;
  return a && mode === 'store' && !Licenses.storeOk(a.id) ? null : a;
}
function appDir(a) { return APPS + '/' + a.id; }
function localOf(a, guestPath) {
  return appDir(a) + '/' + guestPath.replace(/^[A-Za-z]:\\/, '').replace(/\\/g, '/').toLowerCase();
}
function fontPath(f) { return DIR + '/fonts/' + f.p; }
function url(u) { return Catalog.base + u.split('/').map(encodeURIComponent).join('/'); }
function partName(name, j) { return name + '.part' + ('00' + j).slice(-3); }
// The site serves .html with its own Open Graph tags spliced in, so an HTML
// file (Half-Life's order page) never has the catalog's size; the web gets
// the same altered bytes. Every other file must match exactly.
function sizeOk(path, size, n) { return n == null || size === n || /\.html?$/i.test(path); }
function have(env, path, n) {
  var st = env.fs.stat && env.fs.stat(path);
  return !!(st && !st.isDir && sizeOk(path, st.size, n));
}
// On disk with the catalog's size and, unless the caller trusts it (an
// install marked after the hash check), its sha256: a file that fails is
// deleted, so it is fetched again.
function haveChecked(env, path, n, h, trust) {
  if (!have(env, path, n)) return false;
  if (!h || trust || checked[path]) return true;
  if (sha256File(env, path, env.fs.stat(path).size) === h) return (checked[path] = true);
  env.log('[wine] ' + path + ': sha256 differs from the catalog, dropped');
  env.fs.unlink(path);
  return false;
}
function fontsReady(env) {
  for (var i = 0; i < Catalog.fonts.length; i++) if (!have(env, fontPath(Catalog.fonts[i]), Catalog.fonts[i].n)) return false;
  return true;
}
function marked(env, a) { return env.fs.read(appDir(a) + '/.installed') === INSTALLED; }
function installed(env, a) {
  if (!a || !a.files) return false;
  if (installedMemo[a.id] === undefined)
    installedMemo[a.id] = marked(env, a) && fontsReady(env);
  return installedMemo[a.id];
}

// What is still missing for `a`: [{u, dst, n, join}] in fetch order, plus the
// byte total. A split file is one entry per part; the last carries `join`.
function soundfontReady(env) { return have(env, SOUNDFONT.p, SOUNDFONT.n); }
function wantsSoundfont(env, a) { return !!(env.midi && a && MIDI_APPS[a.id] && !soundfontReady(env)); }
// The SoundFont as ranged parts (a part already on disk is not fetched again).
function soundfontQueue(env) {
  var q = [], k = Math.ceil(SOUNDFONT.n / SOUNDFONT.part), sha = shaState();
  for (var j = 0; j < k; j++) {
    var a = j * SOUNDFONT.part, n = Math.min(SOUNDFONT.part, SOUNDFONT.n - a), dst = partName(SOUNDFONT.p, j);
    var join = j === k - 1 ? { dst: SOUNDFONT.p, parts: k, n: SOUNDFONT.n, sha256: SOUNDFONT.sha256, sha: sha } : null;
    if (have(env, dst, n) && !join) continue;
    q.push({ u: SOUNDFONT.u, abs: true, range: [a, a + n - 1], dst: dst, n: n, join: join, have: have(env, dst, n), sha: sha, part: j });
  }
  return q;
}
// Files already on disk are hashed once per session unless the app's marker
// says they were checked when fetched (fonts are shared and small: always).
function plan(env, a) {
  var q = [], total = 0, trust = marked(env, a);
  if (wantsSoundfont(env, a)) soundfontQueue(env).forEach(function (e) { q.push(e); total += e.n; });
  var q0 = q.length;
  Catalog.fonts.forEach(function (f) {
    if (!haveChecked(env, fontPath(f), f.n, f.h, false)) { q.push({ u: f.u, dst: fontPath(f), n: f.n, h: f.h }); total += f.n; }
  });
  var fresh = q.length === q0;
  (a.files || []).forEach(function (f) {
    var dst = localOf(a, f.p);
    if (haveChecked(env, dst, f.n, f.h, trust)) return;
    total += f.n; fresh = false;
    if (!f.k) { q.push({ u: f.u, dst: dst, n: f.n, h: f.h }); return; }
    var sha = f.h ? shaState() : null;
    for (var j = 0; j < f.k; j++) {
      q.push({ u: partName(f.u, j), dst: partName(dst, j), sha: sha, part: j,
        join: j === f.k - 1 ? { dst: dst, parts: f.k, n: f.n, sha256: f.h, sha: sha } : null });
    }
  });
  // An install from before the hash check whose files all passed just now.
  if (fresh && !trust && a.files) { env.fs.write(appDir(a) + '/.installed', INSTALLED); delete installedMemo[a.id]; }
  return { queue: q, total: total };
}

// Hash the whole blocks of part i of a checked file, in order (a part
// already on disk from an earlier try is hashed when the join reaches it).
function shaPart(st, i, b, last) {
  if (!st || st.next !== i) return;
  st.next++;
  if (last) { st.last = b; return; }
  shaBlocks(st.h, b, b.length, st.w);
  st.n += b.length;
}
function join(env, j) {
  // Read straight into the joined buffer: the parts and the file are not
  // held twice (the SoundFont is 32 MB).
  var out = new Uint8Array(j.n), len = 0, i;
  for (i = 0; i < j.parts; i++) {
    var b = env.fs.readBytes(partName(j.dst, i));
    if (!b || len + b.length > j.n) return false;
    if (j.sha) shaPart(j.sha, i, b, i === j.parts - 1);
    out.set(b, len); len += b.length;
  }
  if (len !== j.n) return false;
  // A bad checksum throws the parts away, so the next try fetches them again.
  if (j.sha && (j.sha.next !== j.parts || shaFinish(j.sha, j.sha.last) !== j.sha256)) {
    for (i = 0; i < j.parts; i++) env.fs.unlink(partName(j.dst, i));
    j.bad = true;
    return false;
  }
  if (env.fs.writeBytes(j.dst, out) !== len) return false;
  for (i = 0; i < j.parts; i++) env.fs.unlink(partName(j.dst, i));
  return true;
}

// Fetch everything `a` is missing, one file at a time. `job` is the caller's
// progress record: {got, total, file, done, err, cancelled}; onChange(job)
// runs after every file and once at the end (done or err set).
function download(env, a, onChange) {
  // Store mode: never fetch a program this build does not offer.
  if (!app(a.id)) return { app: a, queue: [], i: 0, got: 0, total: 0, file: '', done: false, err: a.label + ' is not offered in this build', cancelled: false };
  var p = plan(env, a);
  return run(env, { app: a, queue: p.queue, total: p.total }, onChange, function () {
    env.fs.write(appDir(a) + '/.installed', INSTALLED);
    delete installedMemo[a.id];
  });
}
// The SoundFont alone (a program opened MIDI without it): the same job.
function fetchSoundfont(env, onChange) {
  var q = soundfontQueue(env), total = 0;
  q.forEach(function (e) { total += e.n; });
  return run(env, { app: null, queue: q, total: total }, onChange, function () {});
}
function run(env, o, onChange, onDone) {
  var job = { app: o.app, queue: o.queue, i: 0, got: 0, total: o.total, file: '', done: false, err: '', cancelled: false };
  function finish(err) {
    job.err = err || '';
    if (!err) { onDone(); job.done = true; }
    onChange(job);
  }
  function joinErr(j) { return (j.bad ? 'Checksum mismatch for ' : 'Cannot join ') + job.file + (j.bad ? ' (not kept)' : ''); }
  function next() {
    if (job.cancelled) return;
    if (job.i >= job.queue.length) { finish(''); return; }
    var e = job.queue[job.i];
    job.file = e.u.split('/').pop();
    // The last SoundFont part may already be on disk (an interrupted join).
    if (e.have) { job.got += e.n; job.i++; if (e.join && !join(env, e.join)) { finish(joinErr(e.join)); return; } onChange(job); next(); return; }
    var opt = { binary: true };
    if (e.range) opt.headers = { Range: 'bytes=' + e.range[0] + '-' + e.range[1] };
    env.http(e.abs ? e.u : url(e.u), opt, function (res) {
      if (job.cancelled) return;
      if (!res || isNetError(res) || res.status !== (e.range ? 206 : 200) || !res.bytes) {
        finish(netErrorText(res, env) + ' (' + job.file + (res && res.status ? ' HTTP ' + res.status : '') + ')');
        return;
      }
      if (!sizeOk(e.dst, res.bytes.length, e.n)) { finish('Wrong size for ' + job.file); return; }
      // Not what the catalog was generated from: not kept.
      if (e.h && sha256(res.bytes) !== e.h) { finish('Checksum mismatch for ' + job.file + ' (not kept)'); return; }
      if (env.fs.writeBytes(e.dst, res.bytes) !== res.bytes.length) { finish('Cannot write ' + e.dst); return; }
      if (e.sha && !e.join) shaPart(e.sha, e.part, res.bytes, false);
      job.got += res.bytes.length;
      if (e.join && !join(env, e.join)) { finish(joinErr(e.join)); return; }
      job.i++;
      onChange(job);
      next();
    });
  }
  next();
  return job;
}

// opts.readFile for Wine.create: a guest path (absolute, or relative to the
// program's directory) to the cached file, then by file name alone (programs
// that open "CARDS.DLL" or a data file next to them), then the shared fonts.
function fileReader(env, a) {
  var full = {}, base = {};
  (a.files || []).forEach(function (f) {
    var g = f.p.toUpperCase(), loc = localOf(a, f.p);
    full[g] = loc;
    var b = g.split('\\').pop();
    if (!base[b]) base[b] = loc;
  });
  var exeDir = a.exe.toUpperCase().replace(/\\[^\\]*$/, '');
  var cwd = (a.cwd || exeDir).toUpperCase().replace(/\\$/, '');
  var persist = savedFiles(env, a);
  var reader = function (b, path) {
    var p = String(path || b).toUpperCase().replace(/\//g, '\\');
    if (!/^[A-Z]:\\/.test(p)) p = cwd + '\\' + p.replace(/^\.\\/, '');
    // A saved copy shadows the app's own (the web's restore() does the same).
    if (persist && persist.has(p)) {
      var sb = env.fs.readBytes(persist.local(p));
      return sb || new Uint8Array(0);
    }
    var loc = full[p] || base[b.toUpperCase()];
    if (!loc) {
      for (var i = 0; i < Catalog.fonts.length; i++)
        if (Catalog.fonts[i].p === b.toUpperCase()) loc = fontPath(Catalog.fonts[i]);
    }
    if (!loc) return null;
    var st = env.fs.stat(loc);
    if (st && st.size > WHOLE_MAX) return rangedBytes(env, loc, st.size);
    var bytes = env.fs.readBytes(loc);
    return bytes && bytes.length ? bytes : null;
  };
  reader.persist = persist;
  return reader;
}

// The catalog's persistFiles (wine-assembly lib/apps.js, globs over guest
// paths: Diablo's c:\spawn_*.sv): what the guest writes there is kept in
// wine/apps/<id>/saved/<drive>/<path, lower case> and read back on the next
// run. lib/_wine.js calls write/remove (its opts.readFile.persist); match()
// takes an upper-case full guest path.
function savedFiles(env, a) {
  if (!a.persistFiles || !a.persistFiles.length) return null;
  var res = a.persistFiles.map(function (g) {
    return new RegExp('^' + g.toUpperCase().replace(/\//g, '\\').replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
  });
  var root = appDir(a) + '/saved';
  function local(p) { return root + '/' + p.charAt(0).toLowerCase() + '/' + p.slice(3).replace(/\\/g, '/').toLowerCase(); }
  // What is saved now: {UPPER PATH: size}, read once and kept up to date.
  var have = {};
  (function walk(dir, guest) {
    (env.fs.readDirStat(dir) || []).forEach(function (f) {
      var g = guest + f.name.toUpperCase();
      if (f.isDir) walk(dir + '/' + f.name, (guest ? g + '\\' : f.name.toUpperCase() + ':\\'));
      else if (guest) have[g] = f.size;
    });
  })(root, '');
  return {
    match: function (p) { return res.some(function (r) { return r.test(p); }); },
    has: function (p) { return have[p] !== undefined; },
    local: local,
    list: function () { return Object.keys(have).map(function (p) { return { p: p, n: have[p] }; }); },
    write: function (p, bytes) {
      if (env.fs.writeBytes(local(p), bytes) !== bytes.length) throw new Error('cannot write ' + local(p));
      have[p] = bytes.length;
    },
    remove: function (p) { if (have[p] !== undefined) { env.fs.unlink(local(p)); delete have[p]; } },
  };
}

// A file too big to hold in the JS heap (and past env.fs.readBytes' 16 MB
// whole-file cap): Diablo's 50 MB spawn.mpq. Looks enough like a read-only
// Uint8Array for lib/_wine.js (length, subarray, slice) and reads the disk a
// block at a time through env.fs.readBytes(path, offset, length), keeping a
// few recent blocks. The web streams the same file with HTTP ranges
// (wine-assembly lib/apps.js httpRange). lazy: lib/_wine.js refuses writes.
var WHOLE_MAX = 12 * 1024 * 1024, BLOCK = 256 * 1024, KEEP = 24;
function rangedBytes(env, loc, size) {
  var blocks = {}, order = [];
  function block(i) {
    var b = blocks[i];
    if (b) return b;
    b = env.fs.readBytes(loc, i * BLOCK, BLOCK) || new Uint8Array(0);
    blocks[i] = b; order.push(i);
    if (order.length > KEEP) delete blocks[order.shift()];
    return b;
  }
  var v = {
    length: size, lazy: true,
    subarray: function (a, z) {
      a = Math.max(0, a | 0); z = z === undefined ? size : Math.min(size, z);
      if (z <= a) return new Uint8Array(0);
      var i0 = Math.floor(a / BLOCK), i1 = Math.floor((z - 1) / BLOCK);
      if (i0 === i1) return block(i0).subarray(a - i0 * BLOCK, z - i0 * BLOCK);
      var out = new Uint8Array(z - a);
      for (var i = i0, at = 0; i <= i1; i++) {
        var b = block(i), s = i === i0 ? a - i * BLOCK : 0, e = i === i1 ? z - i * BLOCK : b.length;
        out.set(b.subarray(s, e), at); at += e - s;
      }
      return out;
    },
  };
  v.slice = function (a, z) { return new Uint8Array(v.subarray(a, z)); };
  return v;
}

// The DLLs an app brings (loaded as the web does, with its imports).
function dlls(a) {
  return (a.files || []).filter(function (f) { return /\.dll$/i.test(f.p); })
    .map(function (f) { return f.p.split('\\').pop().toUpperCase(); });
}

module.exports = {
  catalog: Catalog, app: app, installed: installed, plan: plan,
  configure: configure, list: list, mode: function () { return mode; },
  license: function (id) { return Licenses.of(id); },
  download: download, fileReader: fileReader, dlls: dlls, localOf: localOf,
  soundfontReady: soundfontReady, wantsSoundfont: wantsSoundfont, fetchSoundfont: fetchSoundfont,
  midiOff: function (a) { return a && MIDI_OFF[a.id] || []; },
  windowMin: function (a) { return a && WINDOW_MIN[a.id] || []; },
  soundfontPath: function () { return VIBE_DATA + '/' + SOUNDFONT.p; }, sha256: sha256,
  installedMark: INSTALLED,
  iconPath: function (a) { return DIR + '/icons/' + a.id + '.png'; },
  iconUrl: function (a) { return a.icon ? url(a.icon) : null; },
  iconCache: function (a) { return DIR + '/icons/' + a.id + '.icon'; },
  // The exe's catalog entry, and its site URL when it is one whole file
  // (the web fetches it just for the icon while the app is not installed).
  exeFile: function (a) {
    var f = (a.files || []).filter(function (x) { return x.p === a.exe; })[0];
    return f ? { path: localOf(a, a.exe), n: f.n, h: f.h, url: f.k ? null : url(f.u) } : null;
  },
};
// The programs this build offers (store mode: the licence-filtered list).
Object.defineProperty(module.exports, 'apps', { enumerable: true, get: list });
