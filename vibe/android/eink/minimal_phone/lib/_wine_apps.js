// berrry.wine program store: the web desktop's catalog (lib/_wine_catalog.js,
// generated from the pinned site version by tools/wine/gen-catalog.js),
// fetched on demand from that site version and cached under vibe/data/wine/.
//
//   wine/apps/<id>/<guest path, lower case>   an app's files (C:\SOL.EXE ->
//                                             wine/apps/sol/sol.exe)
//   wine/apps/<id>/.installed                 the site version, written last
//   wine/fonts/<NAME>.FON                     Win98 fonts, shared
//   wine/icons/<id>.png                       desktop icons
//
// Only what the catalog lists is fetched, and the catalog lists only what the
// site answered 200 for, so nothing here can ask berrry.app for a file it
// does not publish. A file the site split into name.part000.. (> 20 MB) is
// fetched part by part and joined. A cached app runs without the network.
var Catalog = require('_wine_catalog');

var DIR = 'wine';
var APPS = DIR + '/apps';
var byId = {};
Catalog.apps.forEach(function (a) { byId[a.id] = a; });
var installedMemo = {};

function app(id) { return byId[id] || null; }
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
function fontsReady(env) {
  for (var i = 0; i < Catalog.fonts.length; i++) if (!have(env, fontPath(Catalog.fonts[i]), Catalog.fonts[i].n)) return false;
  return true;
}
function installed(env, a) {
  if (!a || !a.files) return false;
  if (installedMemo[a.id] === undefined)
    installedMemo[a.id] = env.fs.read(appDir(a) + '/.installed') === String(Catalog.version) && fontsReady(env);
  return installedMemo[a.id];
}

// What is still missing for `a`: [{u, dst, n, join}] in fetch order, plus the
// byte total. A split file is one entry per part; the last carries `join`.
function plan(env, a) {
  var q = [], total = 0;
  Catalog.fonts.forEach(function (f) {
    if (!have(env, fontPath(f), f.n)) { q.push({ u: f.u, dst: fontPath(f), n: f.n }); total += f.n; }
  });
  (a.files || []).forEach(function (f) {
    var dst = localOf(a, f.p);
    if (have(env, dst, f.n)) return;
    total += f.n;
    if (!f.k) { q.push({ u: f.u, dst: dst, n: f.n }); return; }
    for (var j = 0; j < f.k; j++) {
      q.push({ u: partName(f.u, j), dst: partName(dst, j),
        join: j === f.k - 1 ? { dst: dst, parts: f.k, n: f.n } : null });
    }
  });
  return { queue: q, total: total };
}

function join(env, j) {
  var bufs = [], len = 0, i;
  for (i = 0; i < j.parts; i++) {
    var b = env.fs.readBytes(partName(j.dst, i));
    if (!b) return false;
    bufs.push(b); len += b.length;
  }
  if (len !== j.n) return false;
  var out = new Uint8Array(len), at = 0;
  for (i = 0; i < bufs.length; i++) { out.set(bufs[i], at); at += bufs[i].length; bufs[i] = null; }
  if (env.fs.writeBytes(j.dst, out) !== len) return false;
  for (i = 0; i < j.parts; i++) env.fs.unlink(partName(j.dst, i));
  return true;
}

// Fetch everything `a` is missing, one file at a time. `job` is the caller's
// progress record: {got, total, file, done, err, cancelled}; onChange(job)
// runs after every file and once at the end (done or err set).
function download(env, a, onChange) {
  var p = plan(env, a);
  var job = { app: a, queue: p.queue, i: 0, got: 0, total: p.total, file: '', done: false, err: '', cancelled: false };
  function finish(err) {
    job.err = err || '';
    if (!err) {
      env.fs.write(appDir(a) + '/.installed', String(Catalog.version));
      delete installedMemo[a.id];
      job.done = true;
    }
    onChange(job);
  }
  function next() {
    if (job.cancelled) return;
    if (job.i >= job.queue.length) { finish(''); return; }
    var e = job.queue[job.i];
    job.file = e.u.split('/').pop();
    env.http(url(e.u), { binary: true }, function (res) {
      if (job.cancelled) return;
      if (!res || isNetError(res) || res.status !== 200 || !res.bytes) {
        finish(netErrorText(res, env) + ' (' + job.file + ')');
        return;
      }
      if (!sizeOk(e.dst, res.bytes.length, e.n)) { finish('Wrong size for ' + job.file); return; }
      if (env.fs.writeBytes(e.dst, res.bytes) !== res.bytes.length) { finish('Cannot write ' + e.dst); return; }
      job.got += res.bytes.length;
      if (e.join && !join(env, e.join)) { finish('Cannot join ' + job.file); return; }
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
  return function (b, path) {
    var p = String(path || b).toUpperCase().replace(/\//g, '\\');
    if (!/^[A-Z]:\\/.test(p)) p = cwd + '\\' + p.replace(/^\.\\/, '');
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
  catalog: Catalog, app: app, apps: Catalog.apps, installed: installed, plan: plan,
  download: download, fileReader: fileReader, dlls: dlls, localOf: localOf,
  iconPath: function (a) { return DIR + '/icons/' + a.id + '.png'; },
  iconUrl: function (a) { return a.icon ? url(a.icon) : null; },
};
