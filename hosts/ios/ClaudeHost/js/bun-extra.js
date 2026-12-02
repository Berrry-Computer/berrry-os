// Host-specific tweaks on top of the shared Bun shim (agents/claude-node/bun-shim.js),
// mirroring what agents/claude-node/launch.cjs does on Android.
'use strict';
var G = globalThis, env = G.process.env;
if (G.Bun) G.Bun.isStandaloneExecutable = true;
function dflt(k, v) { if (env[k] === undefined) env[k] = v; }
dflt('DISABLE_AUTOUPDATER', '1');
dflt('USE_BUILTIN_RIPGREP', '0');
// Skip telemetry/metrics side traffic (it goes through axios/http).
dflt('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1');
dflt('SHELL', '/bin/sh');
// Plain TUI, not fullscreen: the alternate screen fights the Berrry
// terminal's own scrollback, and skips the boot-canary ~/.claude.json write.
dflt('CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN', '1');
// JSContext has no WebAssembly. Keep `typeof WebAssembly` checks working and
// make instantiation fail as a normal exception (callers fall back to JS).
if (typeof G.WebAssembly === 'undefined') {
  var msg = 'WebAssembly is not available in the Berrry iOS host';
  var noWasm = function () { throw new Error(msg); };
  G.WebAssembly = {
    Module: function Module() { noWasm(); }, Instance: function Instance() { noWasm(); },
    Memory: function Memory() { noWasm(); }, Table: function Table() { noWasm(); },
    compile: function () { return Promise.reject(new Error(msg)); },
    instantiate: function () { return Promise.reject(new Error(msg)); },
    validate: function () { return false; },
    CompileError: Error, LinkError: Error, RuntimeError: Error,
  };
}

// Startup asks git whether .claude/settings.local.json is tracked
// (`git -C <dir> ls-files --error-unmatch -- ':(icase).claude/settings.local.json'`,
// spawnSync on the JS thread). With no such file in the directory the answer
// is git's own "did not match" (status 1), so give it without running git: one
// native command less before the prompt. A tracked file deleted from the
// working tree reads as untracked; Claude only uses the answer to pick
// whether to warn about gitignore.
(function () {
  var cpm = require('child_process'), fs = require('fs'), path = require('path');
  var realSpawnSync = cpm.spawnSync, SPEC = ':(icase).claude/settings.local.json';
  function absent(dir) {
    var names;
    try { names = fs.readdirSync(dir); } catch (e) { return false; }
    var claude = names.filter(function (n) { return n.toLowerCase() === '.claude'; });
    for (var i = 0; i < claude.length; i++) {
      try { if (fs.readdirSync(path.join(dir, claude[i])).some(function (n) { return n.toLowerCase() === 'settings.local.json'; })) return false; }
      catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return false; }
    }
    return true;
  }
  cpm.spawnSync = function (file, args, opts) {
    if (Array.isArray(args) && args[args.length - 1] === SPEC && args.indexOf('ls-files') >= 0 &&
        args.indexOf('--error-unmatch') >= 0 && /(^|\/)git$/.test(String(file))) {
      var c = args.indexOf('-C'), dir = c >= 0 ? args[c + 1] : (opts && opts.cwd) || G.process.cwd();
      if (absent(String(dir))) {
        var err = "error: pathspec '" + SPEC + "' did not match any file(s) known to git\nDid you forget to 'git add'?\n";
        var text = opts && opts.encoding && opts.encoding !== 'buffer';
        var so = text ? '' : G.Buffer.alloc(0), se = text ? err : G.Buffer.from(err);
        return { pid: 0, output: [null, so, se], stdout: so, stderr: se, status: 1, signal: null };
      }
    }
    return realSpawnSync.apply(this, arguments);
  };
})();

// Bun.spawn: the shared shim returns child_process streams. Bun's Subprocess
// streams are ReadableStreams with text()/json()/bytes()/arrayBuffer(), which
// Claude Code calls (its ripgrep first-use test reads `stdout.text()`). The
// shim also drops `argv0`; Bun's "run myself as <argv0>" (process.execPath +
// argv0, the embedded-ripgrep mode) means the registered tool here.
if (G.Bun && typeof G.Bun.spawn === 'function') {
  var shimSpawn = G.Bun.spawn;
  var collect = function (r) {
    if (!r._bunAll) r._bunAll = new Promise(function (resolve, reject) {
      var chunks = [];
      r.on('data', function (d) { chunks.push(typeof d === 'string' ? G.Buffer.from(d) : G.Buffer.from(d.buffer, d.byteOffset, d.byteLength)); });
      r.once('end', function () { resolve(G.Buffer.concat(chunks)); });
      r.once('error', reject);
    });
    return r._bunAll;
  };
  var addBodyMethods = function (r) {
    if (!r || typeof r.on !== 'function' || typeof r.text === 'function') return;
    r.text = function () { return collect(r).then(function (b) { return b.toString('utf8'); }); };
    r.json = function () { return r.text().then(JSON.parse); };
    r.bytes = function () { return collect(r).then(function (b) { return new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); }); };
    r.arrayBuffer = function () { return r.bytes().then(function (u) { return u.buffer; }); };
  };
  G.Bun.spawn = function (a, b) {
    var arr = Array.isArray(a), cmd = arr ? a : a && a.cmd, opts = (arr ? b : a) || {};
    if (opts.argv0 && Array.isArray(cmd) && cmd[0] === G.process.execPath) {
      cmd = [String(opts.argv0)].concat(cmd.slice(1));
      if (arr) a = cmd; else a = Object.assign({}, a, { cmd: cmd });
    }
    // Catch the ChildProcess the shim creates (it looks child_process.spawn
    // up at call time) to see whether it started.
    var cpm = require('child_process'), cpSpawn = cpm.spawn, child = null;
    cpm.spawn = function () { return (child = cpSpawn.apply(this, arguments)); };
    var sub;
    try { sub = arr ? shimSpawn(a, b) : shimSpawn(a); } finally { cpm.spawn = cpSpawn; }
    // A child that could not start has no pid. Bun throws then; the shim's
    // `exited` would wait for an 'exit' that never comes, and nothing listens
    // for the child's 'error'.
    if (child && child.pid === undefined) {
      child.on('error', function () {});
      var name = String((arr ? a : a.cmd)[0]);
      var e = new Error('ENOENT: no such file or directory, posix_spawn \'' + name + '\'');
      e.code = 'ENOENT'; e.errno = -2; e.syscall = 'posix_spawn'; e.path = name;
      throw e;
    }
    addBodyMethods(sub.stdout); addBodyMethods(sub.stderr);
    return sub;
  };
}
