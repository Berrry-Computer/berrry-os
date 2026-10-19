// Berrry Claude host: Node/Bun-shaped runtime on system JavaScriptCore.
// Evaluated once by ClaudeHost.m with `__host` (native bindings) installed.
// Loads web globals (web.js), process/Buffer, the Bun shim from
// vibe/claude-node, then the user-supplied Claude Code cli.js.
(function () {
  'use strict';
  var G = globalThis;
  var H = G.__host;
  var HOST_DIR = H.hostDirectory;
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
  function isFile(p) { var st = H.stat(p, true, false); return !!st && (st[2] & 0xF000) === 0x8000; }
  function isDir(p) { var st = H.stat(p, true, false); return !!st && (st[2] & 0xF000) === 0x4000; }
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
    var dir = fromDir;
    for (;;) {
      var r = resolveFile(dir + '/node_modules/' + name);
      if (r) return r;
      if (dir === '/' || !dir) break;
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
        var fn = H.compile(H.readFileUtf8(filename), filename);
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
        guard(function () { p.emit('exit', code); });
        if (p.exitCode != null) code = p.exitCode | 0;
      }
      return code;
    },
  };
  // JS-side handles that keep the loop alive (stdin listeners, servers).
  var refCount = 0;
  G.__hostRef = function (d) { refCount += d; };

  // ---------------------------------------------------------------- native events
  var handlers = { fetch: Object.create(null), child: Object.create(null), stdin: Object.create(null) };
  G.__hostHandlers = handlers;
  G.__hostEvent = function (kind, id, a, b, c, d) {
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
    loadHostFile('js/web.js');
    loadHostFile('js/node.js');     // defines builtins, process, Buffer
    report('runtime ready');
    // Bun shim (ours, shared with Android): vibe/claude-node/bun-shim.js.
    var shimDir = HOST_DIR + '/bun';
    loadFile(shimDir + '/bun-shim.js', null);
    loadHostFile('js/bun-extra.js');
    report('bun shim ready');
    var script = H.scriptPath;
    // The `using` lowering costs 1-2 s per start; cache the result next to
    // other temp files, keyed by the bundle's size and mtime.
    var st = H.stat(script, true, true);
    var env = G.process.env;
    var cacheDir = (env.CLAUDE_HOST_CACHE || env.TMPDIR || '/tmp').replace(/\/$/, '');
    var cachePath = cacheDir + '/claude-host-cli-t1-' + st[7] + '-' + Math.floor(st[11]) + '.js';
    loadHostFile('js/transform.js'); // lowering + the __ccDispose helpers it calls
    var body;
    if (H.stat(cachePath, true, false)) {
      body = H.readFileUtf8(cachePath);
      report('read cached transform (' + body.length + ' chars)');
    } else {
      body = transformBundle(script);
      try { H.writeFile(cachePath, body, 0x601, 420); } catch (e) { report('transform cache not written: ' + e.message); }
    }
    var fn = H.compile(body, script);
    body = null;
    report('compiled');
    mainModule = new Module(script, null);
    mainModule.loaded = true;
    G.process.mainModule = mainModule;
    fileCache[script] = mainModule;
    var mainRequire = makeRequire(mainModule);
    if (env.CLAUDE_HOST_TRACE) mainRequire = traceRequire(mainRequire);
    fn.call(mainModule.exports, mainModule.exports, mainRequire, mainModule, script, dirname(script));
    report('cli.js top level done');
  }

  function transformBundle(script) {
    var src = H.readFileUtf8(script);
    report('read cli.js (' + src.length + ' chars)');
    var prefix = '// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {';
    if (src.slice(0, prefix.length) !== prefix) throw new Error('claude: ' + script + ' is not a Bun single-file CJS bundle');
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
})();
