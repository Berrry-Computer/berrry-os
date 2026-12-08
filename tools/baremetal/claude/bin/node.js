'use strict';
// `node` as a just-bash command (tools/just-bash/jb-shell.js commandDirs) for
// a host with no processes: the script runs in this process, on the same
// QuickJS node shim Claude Code runs on (hosts/ios/ClaudeHost/js/node.js).
//
//   node FILE [ARGS]   node -e CODE [ARGS]   node -p EXPR   node - < FILE
//   node --version
//
// Each run gets its own `process` (argv, env, exit, exitCode, stdout,
// stderr, stdin = the command's stdin, 'exit'/'beforeExit' events), console,
// timers and module cache, passed to every module it loads (its own files
// see this `process`, not Claude's). Builtins are shared with Claude Code.
//
// The run ends when its process.exit() is called, or when it has nothing
// left: no timer, immediate, fetch, http request or callback of a builtin
// (fs, zlib, dns, ...) pending. Untracked work (a raw socket, an event
// listener with nothing else pending) does not keep it alive. An uncaught
// error or an unhandled rejection while a run is active is charged to the
// newest run (exit 1), so it does not take Claude Code down. The working
// directory is the command's while any run is active (process-wide: the
// host has one cwd).
const Module = require('module');
const path = require('path');
const fs = require('fs');
const util = require('util');
const { Readable, Writable } = require('stream');
const EventEmitter = require('events');

const G = globalThis;
const realProcess = process;
const VERSION = realProcess.version;

class Exit {
  constructor(code) { this.code = code; }
}

// ---- runs and the global safety nets ------------------------------------
const active = [];
let savedCwd = null;
let savedRejection = null;
function onUncaught(e) {
  const run = active[active.length - 1];
  if (run) run.fail(e);
}
function enter(run, cwd) {
  if (!active.length) {
    savedCwd = realProcess.cwd();
    savedRejection = G.__hostUnhandledRejection;
    G.__hostUnhandledRejection = function (promise, reason) {
      const r = active[active.length - 1];
      if (r) r.fail(reason, true); else if (savedRejection) savedRejection(promise, reason);
    };
    realProcess.on('uncaughtException', onUncaught);
  }
  active.push(run);
  try { realProcess.chdir(cwd); } catch (e) { /* the shell's cwd may be gone */ }
}
function leave(run) {
  const i = active.indexOf(run);
  if (i >= 0) active.splice(i, 1);
  if (!active.length) {
    G.__hostUnhandledRejection = savedRejection;
    realProcess.removeListener('uncaughtException', onUncaught);
    try { realProcess.chdir(savedCwd); } catch (e) { /* ignore */ }
  }
}

function looksLikeEsm(src) {
  return /^\s*(import\s*[\w{*'"]|export\s+(default|const|let|var|function|async|class|\{|\*))/m.test(src);
}
function esmBody(src, filename) {
  if (!G.__ccTransform || !G.__ccTransform.esmToCjs) G.__hostLoadFile('js/transform.js');
  return G.__ccTransform.esmToCjs(src, filename);
}

const SCOPE = ['exports', 'require', 'module', '__filename', '__dirname', 'process', 'console', 'global',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'fetch', 'queueMicrotask'];

function parseArgs(args) {
  const o = { evalSrc: null, print: false, script: null, rest: [], version: false, help: false, stdinScript: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-v' || a === '--version') { o.version = true; return o; }
    if (a === '-h' || a === '--help') { o.help = true; return o; }
    if (a === '-e' || a === '--eval' || a === '-p' || a === '--print' || a === '-pe') {
      if (a !== '-e' && a !== '--eval') o.print = true;
      if (i + 1 >= args.length) { o.error = `${a} requires an argument`; return o; }
      o.evalSrc = args[++i];
      continue;
    }
    if (/^--(eval|print)=/.test(a)) { o.print = a.startsWith('--print'); o.evalSrc = a.slice(a.indexOf('=') + 1); continue; }
    if (a === '--') { if (o.evalSrc === null && i + 1 < args.length) { o.script = args[i + 1]; o.rest = args.slice(i + 2); } else o.rest = args.slice(i + 1); return o; }
    if (a === '-') { o.stdinScript = true; o.rest = args.slice(i + 1); return o; }
    if (a.startsWith('-')) {
      // Flags that take a value: skip it. Anything else (--no-warnings,
      // --enable-source-maps, ...) is accepted and ignored.
      if (/^(-r|--require|--input-type|--import|--loader|--max-old-space-size|--stack-size|--title)$/.test(a)) i++;
      continue;
    }
    if (o.evalSrc !== null) { o.rest = args.slice(i); return o; }
    o.script = a; o.rest = args.slice(i + 1);
    return o;
  }
  return o;
}

module.exports = async function node(args, io) {
  const opt = parseArgs(args);
  if (opt.error) { io.stderr.write(`node: ${opt.error}\n`); return 9; }
  if (opt.version) { io.stdout.write(VERSION + '\n'); return 0; }
  if (opt.help) {
    io.stdout.write('Usage: node [-e CODE | -p EXPR | FILE | -] [ARGS]\n(in-process on the Claude host\'s QuickJS node shim)\n');
    return 0;
  }
  let src, filename;
  if (opt.evalSrc !== null) { src = opt.evalSrc; filename = path.join(io.cwd, '[eval]'); }
  else if (opt.script !== null) {
    filename = path.resolve(io.cwd, opt.script);
    try { if (fs.statSync(filename).isDirectory()) filename = path.join(filename, 'index.js'); }
    catch (e) { if (!/\.[cm]?js$/.test(filename) && fs.existsSync(filename + '.js')) filename += '.js'; }
    try { src = fs.readFileSync(filename, 'utf8'); }
    catch (e) {
      io.stderr.write(`node: cannot find module '${filename}'\n`);
      return 1;
    }
  } else {
    // `node -` or a script piped in; nothing at all: a no-op (no REPL).
    src = io.stdin.toString('utf8');
    filename = path.join(io.cwd, '[stdin]');
    if (!opt.stdinScript && !src.trim()) return 0;
  }
  return runScript(src, filename, opt, io);
};

function runScript(src, filename, opt, io) {
  return new Promise((resolveRun) => {
    let done = false, pending = 0;
    const timers = new Set();
    // ---- the run's process -------------------------------------------------
    const out = new Writable({ write(chunk, enc, cb) { if (!done) io.stdout.write(chunk); cb(); } });
    const err = new Writable({ write(chunk, enc, cb) { if (!done) io.stderr.write(chunk); cb(); } });
    for (const w of [out, err]) {
      // Synchronous, like a pipe in node.
      w.write = function (chunk, enc, cb) {
        if (typeof enc === 'function') { cb = enc; enc = undefined; }
        if (!done) (w === out ? io.stdout : io.stderr).write(typeof chunk === 'string' || chunk instanceof Uint8Array ? chunk : String(chunk));
        if (cb) G.queueMicrotask(cb);
        return true;
      };
      w.isTTY = false; w.columns = 80; w.rows = 24;
      w.fd = w === out ? 1 : 2;
      w.end = function (chunk, enc, cb) { if (typeof chunk === 'function') { cb = chunk; chunk = null; } if (chunk) w.write(chunk, enc); if (cb) G.queueMicrotask(cb); return w; };
      w.hasColors = () => false; w.getColorDepth = () => 1;
    }
    const input = new Readable({ read() {} });
    input.push(io.stdin.length ? io.stdin : null);
    if (io.stdin.length) input.push(null);
    input.isTTY = false; input.fd = 0; input.setRawMode = () => input;

    const proc = Object.create(realProcess);
    EventEmitter.call(proc);
    proc._events = Object.create(null); proc._eventsCount = 0;
    const envObj = Object.assign({}, io.env);
    proc.env = new Proxy(envObj, {
      set(t, k, v) { t[k] = String(v); return true; },
      defineProperty(t, k, d) { t[k] = String(d.value); return true; },
    });
    proc.argv = ['/usr/bin/node'].concat(opt.evalSrc !== null ? [] : [filename]).concat(opt.rest.map(String));
    proc.argv0 = 'node';
    proc.execPath = '/usr/bin/node';
    proc.execArgv = [];
    proc.title = 'node';
    proc.exitCode = undefined;
    // (accessors on Claude's process: own data properties here)
    for (const [k, v] of [['stdout', out], ['stderr', err], ['stdin', input]]) {
      Object.defineProperty(proc, k, { value: v, writable: true, configurable: true, enumerable: true });
    }
    proc.exit = function (code) {
      if (code !== undefined) proc.exitCode = code | 0;
      throw new Exit(proc.exitCode == null ? 0 : proc.exitCode | 0);
    };
    proc.abort = () => { throw new Exit(134); };
    proc.kill = function (pid, sig) {
      if (pid === proc.pid || pid === 0) throw new Exit(128 + 15);
      return realProcess.kill(pid, sig);
    };
    proc.nextTick = function (fn, ...a) { G.queueMicrotask(() => guard(fn, undefined, a)); };

    // ---- console ---------------------------------------------------------
    const counts = {}, times = {};
    let indent = '';
    const line = (w, a) => w.write(indent + util.format.apply(null, a).split('\n').join('\n' + indent) + '\n');
    const con = {
      log: (...a) => line(out, a), info: (...a) => line(out, a), debug: (...a) => line(out, a),
      warn: (...a) => line(err, a), error: (...a) => line(err, a),
      trace: (...a) => line(err, ['Trace: ' + util.format.apply(null, a) + '\n' + (new Error().stack || '').split('\n').slice(1).join('\n')]),
      dir: (o, o2) => line(out, [util.inspect(o, o2)]), table: (o) => line(out, [util.inspect(o)]),
      assert: (v, ...a) => { if (!v) line(err, ['Assertion failed' + (a.length ? ': ' + util.format.apply(null, a) : '')]); },
      count: (l = 'default') => { counts[l] = (counts[l] || 0) + 1; line(out, [`${l}: ${counts[l]}`]); },
      countReset: (l = 'default') => { counts[l] = 0; },
      time: (l = 'default') => { times[l] = Date.now(); },
      timeEnd: (l = 'default') => { line(out, [`${l}: ${(Date.now() - times[l]).toFixed(3)}ms`]); delete times[l]; },
      timeLog: (l = 'default', ...a) => { line(out, [`${l}: ${(Date.now() - times[l]).toFixed(3)}ms`, ...a]); },
      group: (...a) => { if (a.length) line(out, a); indent += '  '; },
      groupEnd: () => { indent = indent.slice(2); },
      clear() {}, profile() {}, profileEnd() {}, timeStamp() {},
    };
    con.groupCollapsed = con.group;
    con.Console = G.console.Console;

    // ---- ending the run ---------------------------------------------------
    function report(e) {
      const s = e && e.stack ? (String(e.stack).indexOf(String(e.message)) >= 0 ? e.stack : `${e}\n${e.stack}`) : 'Uncaught ' + util.inspect(e);
      // The script's frames only: cut where this runner's start.
      const lines = s.split('\n'), cut = lines.findIndex((l) => l.indexOf(__filename) >= 0);
      io.stderr.write((cut > 0 ? lines.slice(0, cut) : lines).join('\n').replace(/\s*at call \(native\)\s*$/, '') + '\n');
    }
    function finish(code) {
      if (done) return;
      try { proc.emit('exit', code); } catch (e) { if (e instanceof Exit) code = e.code; }
      if (proc.exitCode != null && code === 0) code = proc.exitCode | 0;
      done = true;
      for (const t of timers) { G.clearTimeout(t); G.clearImmediate(t); }
      timers.clear();
      leave(run);
      resolveRun(code);
    }
    const run = {
      fail(e, rejection) {
        if (done) return;
        if (e instanceof Exit) { finish(e.code); return; }
        if (proc.listenerCount(rejection ? 'unhandledRejection' : 'uncaughtException') > 0) {
          try { proc.emit(rejection ? 'unhandledRejection' : 'uncaughtException', e); return; }
          catch (e2) { e = e2; if (e instanceof Exit) { finish(e.code); return; } }
        }
        report(e);
        finish(1);
      },
    };
    // Every callback the run hands out goes through here.
    function guard(fn, self, a) {
      if (done) return undefined;
      try { return fn.apply(self, a || []); } catch (e) { run.fail(e); return undefined; }
    }
    io.signal?.addEventListener('abort', () => finish(143), { once: true });

    // ---- tracked async work -----------------------------------------------
    function hold() { pending++; let let_go = false; return () => { if (!let_go) { let_go = true; pending--; idle(); } }; }
    function wrapTimer(set, clear, repeat) {
      return function (fn, ms, ...a) {
        if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function');
        let release = hold(), t;
        const cb = () => { if (!repeat) { timers.delete(t); release(); } guard(fn, t, a); };
        t = set === G.setImmediate ? set(cb) : set(cb, ms);
        timers.add(t);
        const unref = t.unref, ref = t.ref;
        t.unref = function () { release(); return unref ? unref.call(t) : t; };
        t.ref = function () { if (timers.has(t)) release = hold(); return ref ? ref.call(t) : t; };
        t.__release = () => release();
        return t;
      };
    }
    function clearer(clear) {
      return (t) => { if (t && timers.has(t)) { timers.delete(t); t.__release(); } clear(t); };
    }
    const scope = {
      setTimeout: wrapTimer(G.setTimeout, G.clearTimeout, false),
      setInterval: wrapTimer(G.setInterval, G.clearInterval, true),
      setImmediate: wrapTimer(G.setImmediate, G.clearImmediate, false),
      clearTimeout: clearer(G.clearTimeout), clearInterval: clearer(G.clearInterval), clearImmediate: clearer(G.clearImmediate),
      queueMicrotask: (fn) => G.queueMicrotask(() => guard(fn)),
    };
    // A promise the run waits for.
    function track(p) {
      const release = hold();
      p.then(release, release);
      return p;
    }
    scope.fetch = (...a) => track(G.fetch(...a));

    // Builtin modules: callbacks they take and promises they return keep
    // the run alive; http(s) requests until they close.
    const wrapped = new WeakMap();
    function wrapValue(v, depth) {
      if (v === null || (typeof v !== 'object' && typeof v !== 'function') || depth > 2) return v;
      if (wrapped.has(v)) return wrapped.get(v);
      const isFn = typeof v === 'function';
      // Classes (constructors with a prototype of their own) pass through.
      if (isFn && /^class\b/.test(Function.prototype.toString.call(v))) return v;
      const p = new Proxy(v, {
        get(t, k, recv) {
          const x = Reflect.get(t, k, t);
          if (typeof k === 'symbol' || k === 'prototype' || k === 'constructor') return x;
          if (typeof x === 'function' || (k === 'promises' && x && typeof x === 'object')) return wrapValue(x, depth + 1);
          return x;
        },
        apply(t, self, a) {
          a = a.slice();
          let release = null;
          const last = a.length - 1;
          if (last >= 0 && typeof a[last] === 'function') {
            const fn = a[last];
            release = hold();
            a[last] = function () { release(); return guard(fn, this, arguments); };
          }
          let r;
          try { r = Reflect.apply(t, self === p ? v : self, a); } catch (e) { if (release) release(); throw e; }
          if (r && typeof r.then === 'function' && typeof r.on !== 'function') track(Promise.resolve(r).catch(() => {}));
          // a child process (spawn, exec, fork): alive until it closes
          else if (r && typeof r.once === 'function' && typeof r.kill === 'function' && 'pid' in r) {
            const rel = hold();
            r.once('close', rel); r.once('error', rel);
          }
          return r;
        },
        construct(t, a, nt) { return Reflect.construct(t, a, nt === p ? t : nt); },
      });
      wrapped.set(v, p);
      return p;
    }
    function wrapHttp(m) {
      const req = (orig) => function () {
        const r = orig.apply(m, arguments);
        const release = hold();
        r.once('close', release); r.once('error', release);
        r.once('response', (res) => { res.once('end', release); res.once('close', release); });
        return r;
      };
      return Object.assign(Object.create(m), { request: req(m.request), get: req(m.get) });
    }
    const TRACKED = { fs: 1, 'fs/promises': 1, dns: 1, 'dns/promises': 1, zlib: 1, crypto: 1, child_process: 1, 'timers/promises': 1, 'stream/promises': 1, readline: 0 };
    const builtinCache = new Map();
    function builtin(name) {
      if (builtinCache.has(name)) return builtinCache.get(name);
      let m;
      if (name === 'process') m = proc;
      else if (name === 'console') m = con;
      else if (name === 'timers') m = Object.assign({}, require('timers'), scope);
      else if (name === 'http' || name === 'https') m = wrapHttp(require(name));
      else if (TRACKED[name]) m = wrapValue(require(name), 0);
      else m = require(name);
      builtinCache.set(name, m);
      return m;
    }

    // ---- modules: the run's own loader and cache ---------------------------
    const cache = Object.create(null);
    function makeRequire(mod) {
      const req = function (request) {
        request = String(request);
        const bare = request.replace(/^node:/, '');
        if (Module.isBuiltin(bare) || bare === 'process' || bare === 'console') return builtin(bare);
        const file = Module._resolveFilename(request, mod);
        if (Module.isBuiltin(file)) return builtin(file);
        return load(file, mod);
      };
      req.resolve = (request) => {
        const bare = String(request).replace(/^node:/, '');
        return Module.isBuiltin(bare) ? bare : Module._resolveFilename(request, mod);
      };
      req.resolve.paths = () => [];
      req.cache = cache;
      req.main = mainModule;
      return req;
    }
    function Mod(id, parent) { this.id = id; this.filename = id; this.exports = {}; this.loaded = false; this.parent = parent; this.children = []; this.paths = []; }
    function load(file, parent) {
      if (cache[file]) return cache[file].exports;
      const m = new Mod(file, parent);
      cache[file] = m;
      try {
        if (/\.json$/.test(file)) m.exports = JSON.parse(fs.readFileSync(file, 'utf8'));
        else runModule(m, fs.readFileSync(file, 'utf8'), file);
        m.loaded = true;
      } catch (e) { delete cache[file]; throw e; }
      return m.exports;
    }
    // `require` is the wrapper's 2nd parameter: pass it through the outer.
    function runModule(m, code, file) {
      code = code.replace(/^#!.*/, '');
      if (/\.mjs$/.test(file) || (!/\.cjs$/.test(file) && looksLikeEsm(code))) code = esmBody(code, file);
      const outer = G.__host.compile(`return function (${SCOPE.slice(5).join(', ')}) {${code}\n};`, file);
      const req = makeRequire(m);
      const inner = outer.call(m.exports, m.exports, req, m, file, path.dirname(file));
      return inner.call(m.exports, proc, con, G, scope.setTimeout, scope.clearTimeout, scope.setInterval,
        scope.clearInterval, scope.setImmediate, scope.clearImmediate, scope.fetch, scope.queueMicrotask);
    }
    const mainModule = new Mod(filename, null);
    proc.mainModule = mainModule;
    cache[filename] = mainModule;

    // ---- idle: nothing pending for two turns -> beforeExit, exit ----------
    let checking = false;
    function idle() {
      if (done || pending > 0 || checking) return;
      checking = true;
      G.setImmediate(() => G.setTimeout(() => {
        checking = false;
        if (done || pending > 0) return;
        const before = pending;
        try { proc.emit('beforeExit', proc.exitCode == null ? 0 : proc.exitCode | 0); }
        catch (e) { run.fail(e); return; }
        if (pending > before) return; // beforeExit queued more work
        finish(proc.exitCode == null ? 0 : proc.exitCode | 0);
      }, 0));
    }

    // ---- go ------------------------------------------------------------------
    enter(run, io.cwd);
    try {
      if (opt.print) {
        const m = mainModule;
        const fn = G.__host.compile(`return function (${SCOPE.slice(5).join(', ')}) { return eval(${JSON.stringify(src)}); };`, filename);
        const inner = fn.call(m.exports, m.exports, makeRequire(m), m, filename, io.cwd);
        const v = inner.call(m.exports, proc, con, G, scope.setTimeout, scope.clearTimeout, scope.setInterval,
          scope.clearInterval, scope.setImmediate, scope.clearImmediate, scope.fetch, scope.queueMicrotask);
        if (v && typeof v.then === 'function') track(v.then((x) => con.log(x), (e) => run.fail(e, true)));
        else con.log(v);
      } else {
        runModule(mainModule, src, filename);
      }
      mainModule.loaded = true;
    } catch (e) {
      run.fail(e);
    }
    idle();
  });
}
