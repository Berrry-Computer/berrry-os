// Berrry Claude host: Node/Bun-shaped runtime on system JavaScriptCore.
// Evaluated once by ClaudeHost.m with `__host` (native bindings) installed.
// Loads web globals (web.js), process/Buffer, the Bun shim from
// agents/claude-node, then the user-supplied Claude Code cli.js.
(function () {
  'use strict';
  var G = globalThis;
  var H = G.__host;
  var HOST_DIR = H.hostDirectory;
  if (H.env && H.env.CLAUDE_HOST_PROFILE) H.compile(H.readFileUtf8(HOST_DIR + '/js/profile.js'), HOST_DIR + '/js/profile.js')();
  G.global = G;
  if (!Symbol.dispose) Symbol.dispose = Symbol('Symbol.dispose');
  if (!Symbol.asyncDispose) Symbol.asyncDispose = Symbol('Symbol.asyncDispose');
  // JSContext ships without SharedArrayBuffer (no cross-origin isolation);
  // bundles only feature-test it or use it single-threaded.
  if (typeof G.SharedArrayBuffer === 'undefined') {
    G.SharedArrayBuffer = class SharedArrayBuffer extends ArrayBuffer { get growable() { return false; } };
  }
  if (typeof G.queueMicrotask !== 'function') {
    G.queueMicrotask = function (fn) { Promise.resolve().then(fn).catch(function (e) { reportUncaught(e); }); };
  }
  var report = function (s) { try { H.report(s); } catch (_) {} };

  // ---------------------------------------------------------------- errors
  G.__hostErrno = function (errno, code, message, syscall, path) {
    var msg = code + ': ' + String(message).toLowerCase() + (syscall ? ', ' + syscall : '') + (path != null ? " '" + path + "'" : '');
    var e = new Error(msg);
    e.errno = -errno; e.code = code; e.syscall = syscall;
    if (path != null) e.path = path;
    return e;
  };

  // ---------------------------------------------------------------- module system
  var builtins = Object.create(null);   // name -> factory(module)
  var builtinCache = Object.create(null);
  var fileCache = Object.create(null);
  function defineBuiltin(name, factory) { builtins[name] = factory; }
  G.__hostDefineBuiltin = defineBuiltin;

  function dirname(p) { var i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); }
  function normalize(p) {
    var parts = p.split('/'), out = [];
    for (var i = 0; i < parts.length; i++) {
      var s = parts[i];
      if (!s || s === '.') continue;
      if (s === '..') out.pop(); else out.push(s);
    }
    return '/' + out.join('/');
  }
  // The host directory is the read-only app bundle: remember its stats, and
  // keep bare requests from host files inside it (its deps are vendored), so
  // resolving the runtime's ~60 modules does not probe the same paths and every
  // ancestor node_modules again (~380 of 600 startup stats on an iPad).
  var hostStat = Object.create(null), HOST_PREFIX = HOST_DIR + '/';
  function statOf(p) {
    if (p.slice(0, HOST_PREFIX.length) !== HOST_PREFIX) return H.stat(p, true, false);
    var st = hostStat[p];
    if (st === undefined) st = hostStat[p] = H.stat(p, true, false) || 0;
    return st || null;
  }
  function isFile(p) { var st = statOf(p); return !!st && (st[2] & 0xF000) === 0x8000; }
  function isDir(p) { var st = statOf(p); return !!st && (st[2] & 0xF000) === 0x4000; }
  function resolveFile(p) {
    if (isFile(p)) return p;
    if (isFile(p + '.js')) return p + '.js';
    if (isFile(p + '.json')) return p + '.json';
    if (isDir(p)) {
      var pkg = p + '/package.json';
      if (isFile(pkg)) {
        var main = JSON.parse(H.readFileUtf8(pkg)).main;
        if (main) { var r = resolveFile(normalize(p + '/' + main)); if (r) return r; }
      }
      if (isFile(p + '/index.js')) return p + '/index.js';
    }
    return null;
  }
  var VENDOR = HOST_DIR + '/vendor/node_modules';
  function resolve(request, fromDir) {
    if (request.charAt(0) === '/' ) return resolveFile(normalize(request));
    if (request.slice(0, 2) === './' || request.slice(0, 3) === '../' || request === '.' || request === '..')
      return resolveFile(normalize(fromDir + '/' + request));
    var name = request.replace(/\/$/, '');
    var dir = fromDir, inHost = (fromDir + '/').slice(0, HOST_PREFIX.length) === HOST_PREFIX;
    for (;;) {
      var r = resolveFile(dir + '/node_modules/' + name);
      if (r) return r;
      if (dir === '/' || !dir || (inHost && dir === HOST_DIR)) break;
      dir = dirname(dir);
    }
    return resolveFile(VENDOR + '/' + name);
  }

  var notFound = function (request) {
    var e = new Error("Cannot find module '" + request + "'");
    e.code = 'MODULE_NOT_FOUND';
    return e;
  };

  // Node's Module object, patchable the way bun-shim.js does.
  function Module(id, parent) { this.id = id; this.filename = id; this.exports = {}; this.loaded = false; this.parent = parent; this.children = []; this.paths = []; }
  Module._cache = fileCache;
  Module.builtinModules = [];
  Module._resolveFilename = function (request, parent) {
    var bare = request.replace(/^node:/, '');
    if (builtins[bare]) return bare;
    var from = parent && parent.filename ? dirname(parent.filename) : H.cwd();
    var r = resolve(request, from);
    if (!r) throw notFound(request);
    return r;
  };
  Module._load = function (request, parent) {
    if (typeof request === 'string' && request.slice(0, BUNFS.length) === BUNFS) return bunfsRequire(request);
    var bare = request.replace(/^node:/, '');
    if (bare === 'process/' ) bare = 'process';
    if (builtins[bare] && !(bare === 'string_decoder' && request.slice(-1) === '/')) return loadBuiltin(bare);
    var filename = Module._resolveFilename(request, parent);
    if (builtins[filename]) return loadBuiltin(filename);
    return loadFile(filename, parent);
  };
  Module.createRequire = function (filename) {
    var m = new Module(String(filename).replace(/^file:\/\//, ''), null);
    return makeRequire(m);
  };
  Module.isBuiltin = function (n) { return !!builtins[String(n).replace(/^node:/, '')]; };
  Module.prototype.require = function (r) { return Module._load(r, this); };
  Module.Module = Module;
  Module.wrap = function (s) { return '(function (exports, require, module, __filename, __dirname) { ' + s + '\n});'; };
  Module.register = function () {};
  Module.syncBuiltinESMExports = function () {};
  Module.findSourceMap = function () { return undefined; };
  Module._nodeModulePaths = function () { return []; };
  Module._extensions = { '.js': function () {}, '.json': function () {}, '.node': function () {} };
  defineBuiltin('module', function () { return Module; });

  function loadBuiltin(name) {
    if (name in builtinCache) return builtinCache[name];
    var m = { exports: {} };
    builtinCache[name] = m.exports;
    var r = builtins[name](m);
    if (r !== undefined) m.exports = r;
    builtinCache[name] = m.exports;
    return m.exports;
  }
  G.__hostBuiltin = loadBuiltin;

  function makeRequire(mod) {
    var req = function (request) { return Module._load(request, mod); };
    req.resolve = function (request) {
      var bare = String(request).replace(/^node:/, '');
      if (builtins[bare]) return bare;
      return Module._resolveFilename(request, mod);
    };
    req.resolve.paths = function () { return []; };
    req.cache = fileCache;
    req.main = mainModule;
    req.extensions = Module._extensions;
    return req;
  }

  function loadFile(filename, parent) {
    var cached = fileCache[filename];
    if (cached) return cached.exports;
    var m = new Module(filename, parent);
    fileCache[filename] = m;
    try {
      if (/\.json$/.test(filename)) m.exports = JSON.parse(H.readFileUtf8(filename));
      else if (/\.(md|txt|html|css|sh)$/.test(filename)) m.exports = H.readFileUtf8(filename);
      else if (/\.node$/.test(filename)) m.exports = nativeAddonStub(filename);
      else {
        // Like node, a #! line is a comment (blanked to keep line numbers).
        var src = H.readFileUtf8(filename).replace(/^#!.*/, '');
        // `node` runs ES modules lowered to CommonJS (transform.js esmToCjs).
        if (H.nodeMode && (/\.mjs$/.test(filename) || (!/\.cjs$/.test(filename) && looksLikeEsm(src)))) src = esmBody(src, filename);
        var fn = H.compile(src, filename);
        fn.call(m.exports, m.exports, makeRequire(m), m, filename, dirname(filename));
      }
      m.loaded = true;
    } catch (e) { delete fileCache[filename]; throw e; }
    return m.exports;
  }
  function nativeAddonStub() {
    return new Proxy({}, { get: function (_, k) { return (k === Symbol.toPrimitive || k === 'then') ? undefined : function () { return null; }; } });
  }
  var mainModule = null;

  // Modules we do not implement: requiring works (bundles require eagerly),
  // using them throws. Capitalized members are constructible.
  function unsupported(name) {
    var cache = Object.create(null), proxy;
    return proxy = new Proxy({}, {
      get: function (_, k) {
        if (k === '__esModule') return false;
        if (k === 'default') return proxy;
        if (typeof k !== 'string') return undefined;
        if (k in cache) return cache[k];
        var f;
        if (/^[A-Z]/.test(k)) {
          f = class { constructor() { if (H.report) report('unsupported new ' + name + '.' + k); } };
        } else {
          f = function () { var e = new Error(name + '.' + k + '() is not supported by the Berrry iOS host'); e.code = 'ERR_NOT_SUPPORTED'; throw e; };
        }
        cache[k] = f;
        return f;
      },
    });
  }
  G.__hostUnsupported = unsupported;

  // ---------------------------------------------------------------- embedded /$bunfs/root
  // A flattened 2.1.28x+ bundle (tools/ios/flatten-claude-bundle.mjs) reads
  // its skills, templates and READMEs from '/$bunfs/root/...', the paths Bun's
  // standalone binary serves from its embedded module table. The flattener
  // embeds those files as globalThis.__ccBunfs = {root, files: {rel: {t}|{b}}};
  // these wrappers serve the native fs entry points from it (read-only).
  var BUNFS = '/$bunfs/root/';
  var bunfsDirs = null;
  function bunfsFiles() { return G.__ccBunfs && G.__ccBunfs.files; }
  function bunfsRel(p) {
    if (typeof p !== 'string') return null;
    if (p === BUNFS.slice(0, -1)) return '';
    return p.slice(0, BUNFS.length) === BUNFS ? normalize(p).slice(BUNFS.length) : null;
  }
  function bunfsDirSet() {
    if (bunfsDirs) return bunfsDirs;
    bunfsDirs = Object.create(null); bunfsDirs[''] = true;
    var files = bunfsFiles() || {};
    Object.keys(files).forEach(function (rel) {
      for (var i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1)) bunfsDirs[rel.slice(0, i)] = true;
    });
    return bunfsDirs;
  }
  function bunfsBytes(entry) {
    if (entry.u8) return entry.u8;
    if (entry.t != null) {
      var s = unescape(encodeURIComponent(entry.t)), u = new Uint8Array(s.length);
      for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
      return (entry.u8 = u);
    }
    var bin = atob(entry.b), b = new Uint8Array(bin.length);
    for (var j = 0; j < bin.length; j++) b[j] = bin.charCodeAt(j);
    return (entry.u8 = b);
  }
  function bunfsText(entry) {
    if (entry.t != null) return entry.t;
    var u = bunfsBytes(entry), s = '';
    for (var i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
    try { return decodeURIComponent(escape(s)); } catch (_) { return s; }
  }
  function bunfsEnoent(syscall, p) { return G.__hostErrno(2, 'ENOENT', 'No such file or directory', syscall, p); }
  function bunfsStat(rel, isDir) {
    var t = (G.__ccBunfs && G.__ccBunfs.mtime) || 0;
    var size = isDir ? 0 : bunfsBytes(bunfsFiles()[rel]).length;
    return [0, 0, isDir ? 0x41ed : 0x8124, 1, 0, 0, 0, size, 4096, Math.ceil(size / 512), t, t, t, t];
  }
  // Called for every stat/read/realpath at startup (~850 by the prompt):
  // anything that is not a string starting with '/$' (every '/$bunfs/root'
  // path does) goes straight to the native call.
  function wrapNative(name, fn) {
    var orig = H[name];
    H[name] = function (p) {
      if (typeof p !== 'string' || p.charCodeAt(1) !== 36) return orig.apply(H, arguments);
      var rel = bunfsRel(p);
      if (rel === null || !bunfsFiles()) return orig.apply(H, arguments);
      return fn.apply(null, [rel].concat(Array.prototype.slice.call(arguments)));
    };
  }
  wrapNative('stat', function (rel, p, follow, throwIfMissing) {
    if (bunfsFiles()[rel]) return bunfsStat(rel, false);
    if (bunfsDirSet()[rel]) return bunfsStat(rel, true);
    if (throwIfMissing) throw bunfsEnoent('stat', p);
    return undefined;
  });
  wrapNative('readFile', function (rel, p) {
    var e = bunfsFiles()[rel]; if (!e) throw bunfsEnoent('open', p);
    return bunfsBytes(e).slice().buffer;
  });
  wrapNative('readFileUtf8', function (rel, p) {
    var e = bunfsFiles()[rel]; if (!e) throw bunfsEnoent('open', p);
    return bunfsText(e);
  });
  wrapNative('readdir', function (rel, p) {
    if (!bunfsDirSet()[rel]) throw bunfsEnoent('scandir', p);
    var pre = rel ? rel + '/' : '', seen = Object.create(null), out = [];
    var add = function (k, type) { var rest = k.slice(pre.length), name = rest.split('/')[0]; if (!seen[name]) { seen[name] = 1; out.push([name, rest.indexOf('/') >= 0 ? 4 : type]); } };
    Object.keys(bunfsFiles()).forEach(function (k) { if (k.slice(0, pre.length) === pre) add(k, 8); });
    return out;
  });
  wrapNative('access', function (rel, p, mode) {
    if (!bunfsFiles()[rel] && !bunfsDirSet()[rel]) throw bunfsEnoent('access', p);
    if (mode & 2) throw G.__hostErrno(30, 'EROFS', 'Read-only file system', 'access', p);
  });
  wrapNative('realpath', function (rel, p) {
    if (!bunfsFiles()[rel] && !bunfsDirSet()[rel]) throw bunfsEnoent('realpath', p);
    return BUNFS + rel;
  });
  // Streams and fds: materialize the file once under $TMPDIR, open that.
  wrapNative('open', function (rel, p, flags, mode) {
    var e = bunfsFiles()[rel]; if (!e) throw bunfsEnoent('open', p);
    if (flags & 3) throw G.__hostErrno(30, 'EROFS', 'Read-only file system', 'open', p);
    var tmp = ((H.env.TMPDIR || '/tmp').replace(/\/$/, '')) + '/claude-bunfs-' + ((G.__ccBunfs.version) || 'x') + '-' + rel.replace(/\//g, '__');
    if (!H.stat(tmp, true, false)) H.writeFile(tmp, bunfsBytes(e), 0x601, 420);
    return H.open(tmp, flags, mode);
  });
  // Bun's require() of an embedded file: text loader for text assets,
  // a stub for native addons (as launch.cjs does on Android).
  function bunfsRequire(id) {
    if (/\.node$/.test(id)) return nativeAddonStub(id);
    var rel = bunfsRel(id), files = bunfsFiles(), e = files && files[rel];
    if (!e) throw notFound(id);
    if (/\.json$/.test(id)) return JSON.parse(bunfsText(e));
    return bunfsText(e);
  }
  G.__ccRequire = function (id) {
    if (typeof id === 'string' && id.slice(0, BUNFS.length) === BUNFS) return bunfsRequire(id);
    return (mainModule ? makeRequire(mainModule) : makeRequire(new Module(H.cwd() + '/[eval]', null)))(id);
  };
  G.__ccRequire.resolve = function (id) { return bunfsRel(id) !== null ? id : Module._resolveFilename(id, mainModule); };

  // Side files of a split flat bundle (flatten-claude-bundle.mjs --split /
  // --bunfs-file): <cli>.bunfs.json, read when /$bunfs is first touched, and
  // <cli>.cold.js, the chunks no cold start ran, read and evaluated (by the
  // bundle, in its own scope) on the first call of one of their inits.
  // readFileAscii keeps the text an 8-bit JSC string (half the memory).
  G.__ccReadText = function (p) { var s = H.readFileAscii ? H.readFileAscii(p) : undefined; return typeof s === "string" ? s : H.readFileUtf8(p); };
  // The cold file is cut into ~512 KB parts (COLD_PART lines). The bundle
  // calls __ccColdReady(path, evaluate) at its top level; once the first `❯`
  // is on stdout the host reads the file off the loop thread and evaluates it
  // a part per loop turn (a key typed meanwhile waits for one part at most),
  // so the first prompt does not pay for it. __ccLoadCold, the bundle's first
  // call of a cold init, evaluates whatever is left, synchronously.
  // CLAUDE_HOST_COLD_PRELOAD=0: no preload; =N: start N ms after the prompt
  // (default 50).
  var COLD_PART = '//@berrry-cold-part\n';
  var cold = null;
  function coldState(p, evaluate) {
    if (!cold || cold.path !== p) cold = { path: p, evaluate: evaluate, parts: null, next: 0, readMs: 0, evalMs: 0, preloaded: 0, reading: false, done: false };
    return cold;
  }
  function coldParts(text) { var a = text.split(COLD_PART); return a; }
  // QuickJS hosts (engine/claude_host): <cli>.cold.qbc next to the cold file
  // is the same code as bytecode (tools/baremetal/claude/build-split.sh), run
  // as global scripts like the hot .qbc: no parse, and nothing of it is in
  // the heap until a cold init runs. No preload unless
  // CLAUDE_HOST_COLD_PRELOAD=N (> 0): there the point is the memory.
  function coldQbc(p) {
    if (!H.compileFile || !/\.js$/.test(p)) return null;
    var q = p.slice(0, -3) + '.qbc';
    try { return H.stat(q, true, false) ? q : null; } catch (e) { return null; }
  }
  G.__ccLoadCold = function (p, evaluate, why) {
    var c = coldState(p, evaluate), t0 = H.now(), read = 0, q = coldQbc(p);
    if (q) {
      if (c.done) return;
      c.done = true;
      H.compileFile(q)(G.exports, G.require, G.module, G.__filename, G.__dirname);
      c.evalMs = H.now() - t0;
      G.__ccCold = { why: why, at: t0, readMs: 0, evalMs: c.evalMs, syncMs: c.evalMs, parts: 1, preloadedParts: 0, qbc: q };
      report('cold bytecode for ' + why + ': ' + Math.round(c.evalMs) + ' ms');
      return;
    }
    if (!c.parts) { c.parts = coldParts(G.__ccReadText(p)); read = H.now() - t0; c.readMs += read; }
    var t1 = H.now(), left = c.parts.length - c.next;
    while (c.next < c.parts.length) { var part = c.parts[c.next]; c.parts[c.next++] = null; evaluate(part); }
    c.done = true;
    var ms = H.now() - t1;
    c.evalMs += ms;
    G.__ccCold = { why: why, at: t0, readMs: c.readMs, evalMs: c.evalMs, syncMs: read + ms, parts: c.parts.length, preloadedParts: c.parts.length - left };
    report('cold code for ' + why + ': read ' + Math.round(read) + ' ms, eval ' + Math.round(ms) + ' ms (' + left + '/' + c.parts.length + ' parts left by the preload)');
  };
  G.__ccColdReady = function (p, evaluate) {
    var c = coldState(p, evaluate), env = H.env, delay = env.CLAUDE_HOST_COLD_PRELOAD, q = coldQbc(p);
    if (delay === '0' || (q && !(+delay > 0))) return;
    delay = delay == null || delay === '' ? 50 : +delay;
    var write = H.write, armed = true;
    function hasPrompt(d) {
      if (typeof d === 'string') return d.indexOf('\u276f') >= 0;
      if (d && d.byteLength) {
        var u = d instanceof Uint8Array ? d : new Uint8Array(d.buffer || d, d.byteOffset || 0, d.byteLength);
        for (var i = 0; i + 2 < u.length; i++) if (u[i] === 0xE2 && u[i + 1] === 0x9D && u[i + 2] === 0xAF) return true;
      }
      return false;
    }
    function step() {
      if (c.done) return;
      if (c.next >= c.parts.length) { c.done = true; c.preloaded = H.now(); report('cold code preloaded: read ' + Math.round(c.readMs) + ' ms, eval ' + Math.round(c.evalMs) + ' ms in ' + c.parts.length + ' parts'); return; }
      var t = H.now(), part = c.parts[c.next];
      c.parts[c.next++] = null;
      c.evaluate(part);
      c.evalMs += H.now() - t;
      G.setTimeout(step, 1);
    }
    function start() {
      if (q) { G.__ccLoadCold(p, evaluate, 'preload'); return; }
      if (c.parts || c.reading) return;
      var t = H.now();
      function got(text) {
        c.reading = false;
        if (c.parts) return; // __ccLoadCold got there first
        if (typeof text !== 'string') return; // unreadable or not ASCII: leave it to __ccLoadCold
        c.readMs = H.now() - t;
        c.parts = coldParts(text);
        G.setTimeout(step, 1);
      }
      c.reading = true;
      if (H.readFileAsciiAsync) H.readFileAsciiAsync(p, function (text) { guard(got, null, [text]); });
      else got(G.__ccReadText(p));
    }
    H.write = function (fd, d) {
      if (armed && fd === 1 && hasPrompt(d)) {
        armed = false;
        if (H.write === hook) H.write = write;
        G.setTimeout(start, delay);
      }
      return write.apply(H, arguments);
    };
    var hook = H.write;
  };

  // ---------------------------------------------------------------- timers + loop
  var timers = [];          // sorted by when, then seq
  var timerSeq = 0;
  var immediates = [];
  function Timeout(cb, ms, args, repeat) {
    this._cb = cb; this._args = args; this._ms = Math.max(1, +ms || 1); this._repeat = repeat;
    this._ref = true; this._active = true; this._id = ++timerSeq; this._when = 0;
    schedule(this);
  }
  function schedule(t) {
    t._when = H.now() + t._ms;
    var i = timers.length;
    while (i > 0 && timers[i - 1]._when > t._when) i--;
    timers.splice(i, 0, t);
  }
  function unschedule(t) { var i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); }
  Timeout.prototype.ref = function () { this._ref = true; return this; };
  Timeout.prototype.unref = function () { this._ref = false; return this; };
  Timeout.prototype.hasRef = function () { return this._ref; };
  Timeout.prototype.refresh = function () { if (this._active) { unschedule(this); schedule(this); } return this; };
  Timeout.prototype.close = function () { clearTimeout(this); return this; };
  Timeout.prototype[Symbol.toPrimitive] = function () { return this._id; };
  Timeout.prototype[Symbol.dispose] = function () { clearTimeout(this); };
  var timerById = Object.create(null);
  G.setTimeout = function (cb, ms) {
    if (typeof cb !== 'function') throw new TypeError('The "callback" argument must be of type function');
    var t = new Timeout(cb, ms, Array.prototype.slice.call(arguments, 2), false);
    timerById[t._id] = t; return t;
  };
  G.setInterval = function (cb, ms) {
    var t = new Timeout(cb, ms, Array.prototype.slice.call(arguments, 2), true);
    timerById[t._id] = t; return t;
  };
  G.clearTimeout = G.clearInterval = function (t) {
    if (t == null) return;
    if (typeof t !== 'object') t = timerById[t];
    if (!t || !(t instanceof Timeout)) return;
    t._active = false; unschedule(t); delete timerById[t._id];
  };
  function Immediate(cb, args) { this._cb = cb; this._args = args; this._ref = true; this._active = true; }
  Immediate.prototype.ref = function () { this._ref = true; return this; };
  Immediate.prototype.unref = function () { this._ref = false; return this; };
  Immediate.prototype.hasRef = function () { return this._ref; };
  Immediate.prototype[Symbol.dispose] = function () { this._active = false; };
  G.setImmediate = function (cb) { var i = new Immediate(cb, Array.prototype.slice.call(arguments, 1)); immediates.push(i); return i; };
  G.clearImmediate = function (i) { if (i) i._active = false; };

  function reportUncaught(e) {
    // process.exit() unwinds the JS stack with this marker; status is already set.
    if (G.__hostProcessExit && e instanceof G.__hostProcessExit) return;
    try {
      var proc = G.process;
      if (proc && proc.listenerCount && proc.listenerCount('uncaughtException') > 0) { proc.emit('uncaughtException', e, 'uncaughtException'); return; }
    } catch (e2) { e = e2; }
    var s = (e && e.stack) ? (String(e) + '\n' + e.stack) : String(e);
    try { H.write(2, s + '\n', -1); } catch (_) {}
    H.exit(1);
  }
  G.__hostUncaught = reportUncaught;
  // Called by JSC (JSGlobalContextSetUnhandledRejectionCallback) when a
  // rejected promise is left without handlers. Node 15+: fatal by default.
  G.__hostUnhandledRejection = function (promise, reason) {
    var proc = G.process;
    try {
      if (proc && proc.listenerCount && proc.listenerCount('unhandledRejection') > 0) { proc.emit('unhandledRejection', reason, promise); return; }
    } catch (e) { reason = e; }
    reportUncaught(reason);
  };
  function guard(fn, self, args) { try { return fn.apply(self, args || []); } catch (e) { reportUncaught(e); } }

  var exiting = false;
  G.__hostLoop = {
    main: function () { guard(runMain); },
    tick: function () {
      // immediates queued before this tick run now; new ones next tick
      if (immediates.length) {
        var batch = immediates; immediates = [];
        for (var i = 0; i < batch.length; i++) if (batch[i]._active) { batch[i]._active = false; guard(batch[i]._cb, undefined, batch[i]._args); }
      }
      var now = H.now();
      while (timers.length && timers[0]._when <= now) {
        var t = timers.shift();
        if (!t._active) continue;
        if (t._repeat) schedule(t); else { t._active = false; delete timerById[t._id]; }
        guard(t._cb, t, t._args);
      }
    },
    // Separate native call: JSC drains microtasks when tick() returns to
    // native code, and those continuations may schedule more work.
    state: function () {
      var alive = immediates.some(function (x) { return x._active && x._ref; }) || refCount > 0;
      for (var j = 0; j < timers.length && !alive; j++) if (timers[j]._ref) alive = true;
      var delay = immediates.length ? 0 : (timers.length ? Math.max(0, timers[0]._when - H.now()) : -1);
      return { delay: delay, alive: alive };
    },
    exit: function (code) {
      if (exiting) return code;
      exiting = true;
      var p = G.process;
      if (p) {
        if (p.exitCode != null && code === 0) code = p.exitCode | 0;
        p.exitCode = code;
        // A process killed by a signal (process.kill on itself) has no 'exit' event.
        if (!p._signalExit) guard(function () { p.emit('exit', code); });
        if (p.exitCode != null) code = p.exitCode | 0;
      }
      return code;
    },
  };
  // JS-side handles that keep the loop alive (stdin listeners, servers).
  var refCount = 0;
  G.__hostRef = function (d) { refCount += d; };

  // ---------------------------------------------------------------- native events
  var handlers = { fetch: Object.create(null), child: Object.create(null), stdin: Object.create(null), net: Object.create(null), tty: Object.create(null) };
  G.__hostHandlers = handlers;
  G.__hostEvent = function (kind, id, a, b, c, d) {
    if (kind === 'stdin' && G.__hostOnStdin) G.__hostOnStdin();
    var h = handlers[kind] && handlers[kind][id];
    if (h) guard(h, undefined, [a, b, c, d]);
  };

  // ---------------------------------------------------------------- load layers
  function loadHostFile(rel) {
    var path = HOST_DIR + '/' + rel;
    var fn = H.compile(H.readFileUtf8(path), path);
    var m = { exports: {} };
    fn.call(m.exports, m.exports, makeRequire(new Module(path, null)), m, path, dirname(path));
    return m.exports;
  }
  G.__hostLoadFile = loadHostFile;

  function runMain() {
    report('bootstrap');
    loadHostFile('js/es-compat.js'); // ES2023-2025 built-ins missing from iOS 16 JSC
    loadHostFile('js/web.js');
    loadHostFile('js/node.js');     // defines builtins, process, Buffer
    report('runtime ready');
    if (H.nodeMode) { runNode(); return; }
    // Bun shim (ours, shared with Android): agents/claude-node/bun-shim.js.
    var shimDir = HOST_DIR + '/bun';
    loadFile(shimDir + '/bun-shim.js', null);
    loadHostFile('js/bun-extra.js');
    report('bun shim ready');
    var script = H.scriptPath;
    var env = G.process.env;
    var body;
    var head = readHead(script, 200);
    if (head.indexOf(FLAT_MARKER) === 0) {
      // 2.1.28x+ bundle flattened on the Mac (tools/ios/prepare-claude-ios.sh):
      // already one CJS body with `using` lowered by esbuild, so it compiles
      // as-is; there is no transform and nothing to cache.
      if (H.compileFile) {
        // flatten --program: no wrapper; the file runs as a program with the
        // CommonJS names as globals (runScript), so its body is parsed once.
        var program = / program\s*$/.test(head.slice(0, head.indexOf('\n')));
        runScript(program ? null : H.compileFile(script), script, env);
        return;
      }
      body = H.readFileUtf8(script);
      report('read flat bundle (' + body.length + ' chars)');
    } else {
      // Legacy Bun single-file CJS cli.js. The `using` lowering costs 1-2 s
      // per start; cache the result next to other temp files, keyed by the
      // bundle's size and mtime (a re-upload changes both).
      var st = H.stat(script, true, true);
      var cacheDir = (env.CLAUDE_HOST_CACHE || env.TMPDIR || '/tmp').replace(/\/$/, '');
      var cachePath = cacheDir + '/claude-host-cli-t1-' + st[7] + '-' + Math.floor(st[11]) + '.js';
      loadHostFile('js/transform.js'); // lowering + the __ccDispose helpers it calls
      if (H.stat(cachePath, true, false)) {
        body = H.readFileUtf8(cachePath);
        report('read cached transform (' + body.length + ' chars)');
      } else {
        body = transformBundle(script);
        try { H.writeFile(cachePath, body, 0x601, 420); } catch (e) { report('transform cache not written: ' + e.message); }
      }
    }
    var fn = H.compile(body, script);
    body = null;
    runScript(fn, script, env);
  }

  function runScript(fn, script, env) {
    report('compiled');
    mainModule = new Module(script, null);
    mainModule.loaded = true;
    G.process.mainModule = mainModule;
    fileCache[script] = mainModule;
    var mainRequire = makeRequire(mainModule);
    if (env.CLAUDE_HOST_TRACE) mainRequire = traceRequire(mainRequire);
    // Prototype (CLAUDE_HOST_DEFER_ENTRY=ms): a bundle that ends in
    // `__ccDeferEntry(entry)` stops after its top level; run the entry later,
    // as a warm context would when `claude` is typed.
    // CLAUDE_HOST_DEFER_ENTRY=stdin: say `[berrry-warm]` on stderr and run the
    // entry on the first stdin read (the keypress that stands in for `claude`).
    // Warm context (H.warm, ClaudeHost -warm): hold the loop open after the
    // top level, say so, and run the entry when the native side adopts a
    // real `claude` command (argv/env rebound, stdio swapped natively).
    if (H.warm) G.__ccDeferEntry = function (entry) {
      G.__hostRef(1);
      G.__hostAdopt = function (argv, newEnv, startMs) {
        delete G.__hostAdopt;
        G.__hostWarmRss = H.rss ? H.rss() : 0;
        if (G.__hostRebind) G.__hostRebind(argv, newEnv);
        G.__hostRef(-1);
        report('entry');
        G.__hostEntryMs = startMs || H.now();
        entry();
      };
      if (H.warmReady) G.setTimeout(function () { H.warmReady(); }, 0);
    };
    else if (env.CLAUDE_HOST_DEFER_ENTRY) G.__ccDeferEntry = function (entry) {
      function go() { report('entry'); G.__hostEntryMs = H.now(); entry(); }
      if (env.CLAUDE_HOST_DEFER_ENTRY !== 'stdin') { G.setTimeout(go, +env.CLAUDE_HOST_DEFER_ENTRY); return; }
      G.setTimeout(function () {
        G.__hostWarmRss = H.rss ? H.rss() : 0;
        G.__hostRef(1);
        handlers.stdin[0] = function () { delete handlers.stdin[0]; G.__hostRef(-1); go(); };
        H.stdinStart();
        H.write(2, '[berrry-warm rss=' + Math.round(G.__hostWarmRss / 1048576) + 'MB]\r\n', -1);
      }, 0);
    };
    if (fn) fn.call(mainModule.exports, mainModule.exports, mainRequire, mainModule, script, dirname(script));
    else {
      G.exports = mainModule.exports; G.require = mainRequire; G.module = mainModule;
      G.__filename = script; G.__dirname = dirname(script);
      H.compileFile(script, true);
    }
    report('cli.js top level done');
  }

  // The `node` command: a script file (CJS, or ESM lowered by
  // __ccTransform.esmToCjs), or -e/-p/stdin source run as [eval]/[stdin].
  function runNode() {
    var env = G.process.env;
    if (H.evalSource != null) {
      var name = H.cwd() + '/' + H.evalName;
      var src = String(H.evalSource);
      if (H.evalName === '[stdin]' && looksLikeEsm(src)) src = esmBody(src, name);
      var m = new Module(name, null);
      m.loaded = true;
      fileCache[name] = m;
      var req = makeRequire(m);
      if (H.evalPrint) {
        // -p: the value of the last expression, printed like console.log.
        var value = (0, eval)('(function (exports, require, module, __filename, __dirname) { return eval(' + JSON.stringify(src) + '); })')
          .call(m.exports, m.exports, req, m, name, H.cwd());
        if (value && typeof value.then === 'function') value.then(function (v) { G.console.log(v); }, reportUncaught);
        else G.console.log(value);
        return;
      }
      var fn = H.compile(src, name);
      fn.call(m.exports, m.exports, req, m, name, H.cwd());
      return;
    }
    var script = H.scriptPath;
    if (!H.stat(script, true, false)) {
      var err = new Error("Cannot find module '" + script + "'");
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    }
    mainModule = new Module(script, null);
    G.process.mainModule = mainModule;
    fileCache[script] = mainModule;
    var body = H.readFileUtf8(script).replace(/^#!.*/, '');
    if (/\.mjs$/.test(script) || (!/\.cjs$/.test(script) && looksLikeEsm(body))) body = esmBody(body, script);
    var main = H.compile(body, script);
    body = null;
    mainModule.loaded = true;
    main.call(mainModule.exports, mainModule.exports, makeRequire(mainModule), mainModule, script, dirname(script));
  }
  function looksLikeEsm(src) {
    return /^\s*(import\s*[\w{*'"]|export\s+(default|const|let|var|function|async|class|\{|\*))/m.test(src);
  }
  function esmBody(src, filename) {
    if (!G.__ccTransform || !G.__ccTransform.esmToCjs) loadHostFile('js/transform.js');
    return G.__ccTransform.esmToCjs(src, filename);
  }

  var FLAT_MARKER = '// berrry-claude-ios-flat ';
  function readHead(path, n) {
    var fd = H.open(path, 0, 0), buf = new Uint8Array(n);
    try { n = H.read(fd, buf, 0, n, 0); } finally { H.close(fd); }
    var s = '';
    for (var i = 0; i < n; i++) s += String.fromCharCode(buf[i]);
    return s;
  }
  function transformBundle(script) {
    var src = H.readFileUtf8(script);
    report('read cli.js (' + src.length + ' chars)');
    var prefix = '// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {';
    if (src.slice(0, prefix.length) !== prefix) {
      throw new Error('claude: ' + script + ' is neither a Bun single-file CJS bundle nor a flattened bundle.\n' +
        'Claude Code 2.1.28x+ ships an ESM code-split bundle: prepare it on a Mac with tools/ios/prepare-claude-ios.sh.');
    }
    var body = src.slice(prefix.length).replace(/\s+$/, '');
    if (body.slice(-2) !== '})') throw new Error('claude: unexpected bundle trailer');
    body = body.slice(0, -2);
    src = null;
    var lowered = G.__ccTransform.lowerUsing(body);
    body = lowered.src;
    // Same rewrite as launch.cjs: the Bash tool's grep/find shadowing re-execs
    // process.execPath as ugrep/bfs; export an empty path instead.
    body = body.replace(/(getEnvironmentOverrides\([^)]*\)\{[^;]{0,60};if\([\w$]+\[[\w$]+\]=)process\.execPath/g, '$1(process.env.VIBE_CC_EXECPATH||"")');
    report('transformed (' + lowered.count + ' using sites)');
    return body;
  }

  // CLAUDE_HOST_TRACE=1: log each builtin require and first use of each member.
  function traceRequire(inner) {
    var seen = Object.create(null), proxies = Object.create(null);
    var log = function (k) { if (!seen[k]) { seen[k] = 1; H.write(2, '[trace] ' + k + '\n', -1); } };
    var req = function (r) {
      log('require ' + r);
      var m = inner(r), bare = String(r).replace(/^node:/, '');
      if (!builtins[bare] || (typeof m !== 'object' && typeof m !== 'function') || m === null) return m;
      return proxies[bare] || (proxies[bare] = new Proxy(m, { get: function (t, k) { if (typeof k === 'string') log(bare + '.' + k); return t[k]; } }));
    };
    Object.assign(req, inner);
    return req;
  }
  if (G.__hostProfileInstall) G.__hostProfileInstall();
})();
