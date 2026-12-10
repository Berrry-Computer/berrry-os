// Host runtime for raised Bun AOT programs (tools/bun-aot/raise.mjs output).
//
// A raised program names every builtin it uses the way Bun's builtin table does
// (`$B("node:path")`, `$B("Buffer.prototype.subarray")`, `$B("%TypedArray%.prototype.set")`,
// `$B("%LinkTimeConstant:promiseResolve%")`, `$B("Bun")`), and calls Bun's Node-compat module
// functions as `$B("@fs.readFileSync")`. This file maps those names onto the host:
//
//   claude-qjs  engine/claude_host + the Node layer hosts/ios/ClaudeHost/js/* (require, process,
//               Buffer, Bun shim): the target
//   node        its own modules; Bun.* filled here
//   qjs --std   no require: pure-JS names only (globals, intrinsics, link-time constants)
//
// Load it before the raised program (tools/bun-aot/runprog.sh does). It installs
// globalThis.__bunAotHost = { resolve(name), has(name), missing: {name: count} }; the raised
// prelude's $B uses it when present. Names it cannot map resolve to a function that throws
// "bun host: <name>" when used, and are counted in `missing`.
//
// Generic: nothing here comes from any particular program. Fills are the Bun / Node API as
// documented (bun.sh/docs/api, nodejs.org/api), written over whatever the host already has.
(function (G) {
  'use strict';
  if (G.__bunAotHost) return;
  var req = typeof require === 'function' ? require : typeof G.require === 'function' ? G.require : null;
  var missing = Object.create(null), cache = new Map();

  function mod(spec) {
    if (!req) throw new Error('bun host: no require on this host (' + spec + ')');
    var bare = String(spec).replace(/^node:/, '');
    if (bare === 'bun') return G.Bun;
    try { return req(spec); } catch (e) { return req(bare); }
  }

  // ------------------------------------------------------------ JSC intrinsics with no global path
  var itp = function (it) { return { prototype: Object.getPrototypeOf(it) }; };
  var intrinsics = {
    '%ArrayIterator%': function () { return itp([][Symbol.iterator]()); },
    '%StringIterator%': function () { return itp(''[Symbol.iterator]()); },
    '%MapIterator%': function () { return itp(new Map()[Symbol.iterator]()); },
    '%SetIterator%': function () { return itp(new Set()[Symbol.iterator]()); },
    '%RegExpStringIterator%': function () { return itp(''.matchAll(/a/g)); },
    '%Generator%': function () { return Object.getPrototypeOf(function* () {}); },
    '%AsyncGenerator%': function () { return Object.getPrototypeOf(async function* () {}); },
    '%GeneratorFunction%': function () { return Object.getPrototypeOf(function* () {}).constructor; },
    '%AsyncGeneratorFunction%': function () { return Object.getPrototypeOf(async function* () {}).constructor; },
    '%AsyncFunction%': function () { return Object.getPrototypeOf(async function () {}).constructor; },
    '%TypedArray%': function () { return Object.getPrototypeOf(Uint8Array); },
    '%AsyncIterator%': function () { return { prototype: Object.getPrototypeOf(Object.getPrototypeOf(async function* () {}).prototype) }; },
    '%IteratorHelper%': function () { return typeof Iterator === 'function' && Iterator.prototype.map ? itp([].values().map(function (x) { return x; })) : { prototype: {} }; },
    // Bun's native classes behind Node / Bun APIs: the host's equivalents
    '%NodeJSFS%': function () { var fs = mod('fs'); return { prototype: fs }; },
    '%Stats%': function () { return mod('fs').Stats; },
    '%BigIntStats%': function () { return mod('fs').Stats; },
    '%Dirent%': function () { return mod('fs').Dirent; },
    '%EventEmitter%': function () { return mod('events'); },
    '%Timeout%': function () { var t = setTimeout(function () {}, 0); clearTimeout(t); return t && typeof t === 'object' ? t.constructor : Object; },
    '%Subprocess%': function () { return Subprocess; },
    '%FileSink%': function () { return FileSink; },
    '%BunFile%': function () { return BunFile; },
  };

  // ------------------------------------------------------------ JSC link-time constants
  // (@-names of JSC's builtin JS that compiled code calls directly)
  var LTC = {
    typedArrayLength: function (a) { return a.length; },
    isTypedArrayOutOfBounds: function () { return false; },
    typedArrayFromFast: function (C, items) { return C.from(items); },
    arrayFromFastWithoutMapFn: function (C, items) { return Array.from(items); },
    toIntegerOrInfinity: function (v) { var n = Number(v); return n !== n ? 0 : Math.trunc(n); },
    toLength: function (v) { var n = Number(v); n = n !== n ? 0 : Math.trunc(n); return Math.min(Math.max(n, 0), Number.MAX_SAFE_INTEGER); },
    promiseResolve: function (C, v) { return (C || Promise).resolve(v); },
    promiseReject: function (C, e) { return (C || Promise).reject(e); },
    newResolvedPromise: function (v) { return Promise.resolve(v); },
    newRejectedPromise: function (e) { return Promise.reject(e); },
    newPromiseCapability: function (C) { var c = {}; c.promise = new (C || Promise)(function (r, j) { c.resolve = r; c.reject = j; }); return c; },
    instanceOf: function (v, C) { return v instanceof C; },
    isArray: Array.isArray,
    isCallable: function (v) { return typeof v === 'function'; },
    isConstructor: function (v) { try { Reflect.construct(String, [], v); return true; } catch (e) { return false; } },
    makeTypeError: function (m) { return new TypeError(m); },
    makeRangeError: function (m) { return new RangeError(m); },
    iteratorHelperCreate: function (it, next) { return { next: next, [Symbol.iterator]: function () { return this; } }; },
    wrapForValidIteratorCreate: function (it) { return { next: function () { return it.next(); }, [Symbol.iterator]: function () { return this; } }; },
    asyncFromSyncIteratorCreate: function (it) {
      return { next: function (v) { var r = it.next(v); return Promise.resolve(r.value).then(function (x) { return { value: x, done: r.done }; }); },
        return: function (v) { return Promise.resolve(it.return ? it.return(v) : { value: v, done: true }); },
        [Symbol.asyncIterator]: function () { return this; } };
    },
  };

  // ------------------------------------------------------------ Bun.* over Node APIs
  // BunFile: a lazy file reference (bun.sh/docs/api/file-io)
  function BunFile(path, opts) {
    if (!(this instanceof BunFile)) return new BunFile(path, opts);
    this.name = typeof path === 'number' ? undefined : String(path instanceof URL ? mod('url').fileURLToPath(path) : path);
    this.fd = typeof path === 'number' ? path : undefined;
    this.type = (opts && opts.type) || mimeOf(this.name);
  }
  function mimeOf(n) {
    var ext = n ? (/\.([a-z0-9]+)$/i.exec(n) || [])[1] : '';
    return { json: 'application/json;charset=utf-8', txt: 'text/plain;charset=utf-8', js: 'text/javascript;charset=utf-8', html: 'text/html;charset=utf-8', md: 'text/markdown;charset=utf-8' }[String(ext).toLowerCase()] || 'application/octet-stream';
  }
  function bufOf(f) { var fs = mod('fs'); return f.fd !== undefined ? fs.readFileSync(f.fd) : fs.readFileSync(f.name); }
  BunFile.prototype = {
    constructor: BunFile,
    get size() { try { return this.fd !== undefined ? mod('fs').fstatSync(this.fd).size : mod('fs').statSync(this.name).size; } catch (e) { return 0; } },
    get lastModified() { try { return mod('fs').statSync(this.name).mtimeMs; } catch (e) { return 0; } },
    text: function () { var f = this; return new Promise(function (r) { r(bufOf(f).toString('utf8')); }); },
    json: function () { return this.text().then(JSON.parse); },
    bytes: function () { var f = this; return new Promise(function (r) { var b = bufOf(f); r(new Uint8Array(b.buffer, b.byteOffset, b.byteLength)); }); },
    arrayBuffer: function () { return this.bytes().then(function (u) { return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength); }); },
    exists: function () { var f = this; return Promise.resolve(f.fd !== undefined || mod('fs').existsSync(f.name)); },
    delete: function () { var f = this; return new Promise(function (r) { mod('fs').unlinkSync(f.name); r(); }); },
    unlink: function () { return this.delete(); },
    stat: function () { var f = this; return new Promise(function (r) { r(mod('fs').statSync(f.name)); }); },
    writer: function () { return new FileSink(this); },
    stream: function () { var f = this; return new ReadableStream({ start: function (c) { var b = bufOf(f); c.enqueue(new Uint8Array(b.buffer, b.byteOffset, b.byteLength)); c.close(); } }); },
    write: function (data) { return bunWrite(this, data); },
  };
  // FileSink: an incremental writer (Bun.file(p).writer(), Bun.stdout.writer())
  function FileSink(file) {
    this._file = file; this._fd = file.fd !== undefined ? file.fd : mod('fs').openSync(file.name, 'w'); this._own = file.fd === undefined;
  }
  FileSink.prototype = {
    constructor: FileSink,
    write: function (d) { var b = toBytes(d); mod('fs').writeSync(this._fd, b); return b.length; },
    flush: function () { return 0; },
    end: function () { if (this._own && this._fd !== null) { mod('fs').closeSync(this._fd); this._fd = null; } return 0; },
    ref: function () {}, unref: function () {},
  };
  function toBytes(d) {
    var B = G.Buffer || mod('buffer').Buffer;
    if (typeof d === 'string') return B.from(d, 'utf8');
    if (d instanceof ArrayBuffer) return B.from(new Uint8Array(d));
    if (ArrayBuffer.isView(d)) return B.from(d.buffer, d.byteOffset, d.byteLength);
    return B.from(String(d), 'utf8');
  }
  function bunWrite(dest, data) {
    var fs = mod('fs');
    var target = dest instanceof BunFile ? dest : new BunFile(dest);
    var go = function (bytes) {
      if (target.fd !== undefined) fs.writeSync(target.fd, bytes); else fs.writeFileSync(target.name, bytes);
      return bytes.length;
    };
    if (data instanceof BunFile) return data.bytes().then(function (u) { return go(toBytes(u)); });
    if (data && typeof data.arrayBuffer === 'function' && !ArrayBuffer.isView(data)) return data.arrayBuffer().then(function (a) { return go(toBytes(a)); });
    return new Promise(function (r) { r(go(toBytes(data))); });
  }
  // Subprocess over child_process (bun.sh/docs/api/spawn): exited, exitCode, stdout/stderr as
  // streams with text()/json()/bytes(), kill()
  function Subprocess(cmd, opts) {
    var cp = mod('child_process'), self = this;
    opts = opts || {};
    var pipe = function (v, d) { return v === 'inherit' ? 'inherit' : v === 'ignore' || v === null ? 'ignore' : v === undefined ? d : 'pipe'; };
    var c = cp.spawn(cmd[0], cmd.slice(1), { cwd: opts.cwd, env: opts.env, stdio: [pipe(opts.stdin, 'ignore'), pipe(opts.stdout, 'pipe'), pipe(opts.stderr, 'inherit')] });
    this._c = c; this.pid = c.pid; this.exitCode = null; this.signalCode = null; this.killed = false;
    this.stdin = c.stdin ? { write: function (d) { c.stdin.write(toBytes(d)); return d.length; }, end: function () { c.stdin.end(); }, flush: function () {} } : undefined;
    this.stdout = c.stdout ? bodyOf(c.stdout) : undefined;
    this.stderr = c.stderr ? bodyOf(c.stderr) : undefined;
    this.exited = new Promise(function (resolve) {
      c.on('error', function () { self.exitCode = 127; resolve(127); });
      c.on('exit', function (code, sig) { self.exitCode = code; self.signalCode = sig; if (opts.onExit) opts.onExit(self, code, sig); resolve(code === null ? 128 : code); });
    });
  }
  Subprocess.prototype.kill = function (s) { this.killed = true; this._c.kill(s); };
  Subprocess.prototype.ref = function () {}; Subprocess.prototype.unref = function () {};
  function bodyOf(r) {
    var all = null, B = G.Buffer || mod('buffer').Buffer;
    var collect = function () {
      if (!all) all = new Promise(function (resolve, reject) { var ch = []; r.on('data', function (d) { ch.push(typeof d === 'string' ? B.from(d) : d); }); r.once('end', function () { resolve(B.concat(ch)); }); r.once('error', reject); });
      return all;
    };
    r.text = function () { return collect().then(function (b) { return b.toString('utf8'); }); };
    r.json = function () { return r.text().then(JSON.parse); };
    r.bytes = function () { return collect().then(function (b) { return new Uint8Array(b.buffer, b.byteOffset, b.byteLength); }); };
    r.arrayBuffer = function () { return r.bytes().then(function (u) { return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength); }); };
    return r;
  }
  function spawnSync(a, b) {
    var arr = Array.isArray(a), cmd = arr ? a : a.cmd, opts = (arr ? b : a) || {};
    var r = mod('child_process').spawnSync(cmd[0], cmd.slice(1), { cwd: opts.cwd, env: opts.env, input: opts.stdin && typeof opts.stdin !== 'string' && !ArrayBuffer.isView(opts.stdin) ? undefined : opts.stdin });
    return { pid: r.pid, exitCode: r.status, signalCode: r.signal, success: r.status === 0, stdout: r.stdout, stderr: r.stderr };
  }
  function which(name, opts) {
    var fs = mod('fs'), path = mod('path'), P = (opts && opts.PATH) || (G.process && G.process.env.PATH) || '';
    if (String(name).indexOf('/') >= 0) { try { fs.accessSync(name, 1); return String(name); } catch (e) { return null; } }
    var dirs = P.split(':');
    for (var i = 0; i < dirs.length; i++) { if (!dirs[i]) continue; var p = path.join(dirs[i], name); try { if (fs.statSync(p).isFile()) { fs.accessSync(p, 1); return p; } } catch (e) {} }
    return null;
  }
  var BUN_FILLS = {
    version: function () { return '1.4.6'; },
    revision: function () { return ''; },
    argv: function () { return G.process ? G.process.argv : []; },
    env: function () { return G.process ? G.process.env : {}; },
    main: function () { return G.process && G.process.argv[1]; },
    isMainThread: function () { return true; },
    file: function () { return function (p, o) { return new BunFile(p, o); }; },
    write: function () { return bunWrite; },
    stdout: function () { return new BunFile(1); },
    stderr: function () { return new BunFile(2); },
    stdin: function () { return new BunFile(0); },
    spawn: function () { return function (a, b) { var arr = Array.isArray(a); return new Subprocess(arr ? a : a.cmd, arr ? b : a); }; },
    spawnSync: function () { return spawnSync; },
    which: function () { return which; },
    sleep: function () { return function (ms) { return new Promise(function (r) { setTimeout(r, ms instanceof Date ? ms - Date.now() : ms); }); }; },
    sleepSync: function () { return function (ms) { var e = Date.now() + ms; while (Date.now() < e); }; },
    nanoseconds: function () { var t0 = Date.now(); return function () { return Math.round((G.performance ? G.performance.now() : Date.now() - t0) * 1e6); }; },
    inspect: function () { return function (v, o) { return mod('util').inspect(v, o); }; },
    deepEquals: function () { return function (a, b) { try { mod('assert').deepStrictEqual(a, b); return true; } catch (e) { return false; } }; },
    escapeHTML: function () { return function (s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' }[c]; }); }; },
    fileURLToPath: function () { return function (u) { return mod('url').fileURLToPath(u); }; },
    pathToFileURL: function () { return function (p) { return mod('url').pathToFileURL(p); }; },
    stringWidth: function () { return function (s) { return String(s).replace(/\x1b\[[0-9;]*m/g, '').length; }; },
    stripANSI: function () { return function (s) { return String(s).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, ''); }; },
    peek: function () { var p = function (v) { return v; }; p.status = function (v) { return v instanceof Promise ? 'pending' : 'fulfilled'; }; return p; },
    gc: function () { return function () {}; },
    readableStreamToText: function () { return function (s) { return new Response(s).text(); }; },
    readableStreamToJSON: function () { return function (s) { return new Response(s).json(); }; },
    readableStreamToArrayBuffer: function () { return function (s) { return new Response(s).arrayBuffer(); }; },
    CryptoHasher: function () {
      return function CryptoHasher(alg) { var h = mod('crypto').createHash(alg); this.update = function (d) { h.update(d); return this; }; this.digest = function (e) { return h.digest(e); }; };
    },
    hash: function () { return function (d) { var b = toBytes(d), h = 5381; for (var i = 0; i < b.length; i++) h = (h * 33 + b[i]) >>> 0; return h; }; },
  };
  function fillBun() {
    var B = G.Bun;
    if (!B) { B = {}; try { Object.defineProperty(G, 'Bun', { value: B, writable: true, configurable: true }); } catch (e) { G.Bun = B; } }
    Object.keys(BUN_FILLS).forEach(function (k) {
      if (k in B) return;
      var made = false, v;
      Object.defineProperty(B, k, { configurable: true, enumerable: true, get: function () { if (!made) { v = BUN_FILLS[k](); made = true; } return v; }, set: function (x) { v = x; made = true; } });
    });
    return B;
  }

  // ------------------------------------------------------------ name -> value
  // the last step of a path reads the property's descriptor first: an accessor on a prototype
  // (URL.prototype.hostname, %TypedArray%.prototype.byteLength, RegExp.prototype.flags) is named by
  // its getter, which is what compiled code calls with a receiver
  function walk(v, ps, i) {
    for (; i < ps.length; i++) {
      if (v === undefined || v === null) return undefined;
      var k = ps[i].slice(0, 2) === '@@' ? Symbol[ps[i].slice(2)] : ps[i];
      if (i === ps.length - 1 && ps[i - 1] === 'prototype') {
        for (var o = Object(v); o; o = Object.getPrototypeOf(o)) {
          var d = Object.getOwnPropertyDescriptor(o, k);
          if (d) return 'value' in d ? d.value : d.get;
        }
        return undefined;
      }
      v = v[k];
    }
    return v;
  }
  // web / Node APIs a Bun program may name that some hosts lack (Bun has them)
  var GLOBAL_FILLS = {
    reportError: function () { return function reportError(e) { setTimeout(function () { throw e; }, 0); }; },
  };
  Object.keys(GLOBAL_FILLS).forEach(function (k) { if (!(k in G)) G[k] = GLOBAL_FILLS[k](); });
  if (typeof URLSearchParams === 'function' && !URLSearchParams.prototype.toJSON) {
    Object.defineProperty(URLSearchParams.prototype, 'toJSON', { configurable: true, writable: true, value: function toJSON() {
      var o = {}; this.forEach(function (v, k) { o[k] = k in o ? [].concat(o[k], v) : v; }); return o; } });
  }
  // Bun's builtin module ids with no node: prefix (ws, undici, ...): the host's module of that
  // name; internal/* are Bun's own helpers with no host equivalent
  function moduleId(name) {
    if (!/^[a-z][\w-]*(\/[\w-]+)*$/.test(name) || /^internal\//.test(name) || name in G) return undefined;
    try { return mod(name); } catch (e) { return undefined; }
  }
  function lookup(name) {
    var m;
    name = name.replace(/\[Symbol\.(\w+)\]/g, '@@$1');   // well-known symbol keys (builtintable.mjs)
    if ((m = /^%LinkTimeConstant:(\w+)%$/.exec(name))) return LTC[m[1]];
    if (name[0] === '@') { var d = name.indexOf('.'); return d < 0 ? mod(name.slice(1)) : walk(mod(name.slice(1, d)), name.slice(d + 1).split('.'), 0); }
    // node:path, node:fs/promises.readFile, bun:sqlite.Database (module names hold '/', never '.')
    if ((m = /^((?:node|bun):[\w\/]+)(?:\.(.*))?$/.exec(name))) return m[2] ? walk(mod(m[1]), m[2].split('.'), 0) : mod(m[1]);
    var ps = name.split('.');
    if (ps[0][0] === '%') { var f = intrinsics[ps[0]]; return f ? walk(f(), ps, 1) : undefined; }
    if (ps[0] === 'Bun') return walk(fillBun(), ps, 1);
    var v = walk(G, ps, 0);
    return v === undefined && ps.length === 1 ? moduleId(name) : v;
  }
  function resolve(name) {
    if (cache.has(name)) return cache.get(name);
    var v;
    try { v = lookup(name); } catch (e) { v = undefined; }
    if (v === undefined && !/^(undefined|globalThis\.undefined)$/.test(name)) {
      missing[name] = (missing[name] || 0) + 1;
      v = function () { throw new Error('bun host: ' + name + ' is not provided by this host'); };
      v.$missing = name;
    }
    cache.set(name, v);
    return v;
  }
  function has(name) { var v = resolve(name); return !(typeof v === 'function' && v.$missing); }
  G.__bunAotHost = { resolve: resolve, has: has, missing: missing, fillBun: fillBun, BunFile: BunFile, Subprocess: Subprocess };
  if (req) fillBun();
})(globalThis);
