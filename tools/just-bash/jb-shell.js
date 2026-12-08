'use strict';
// just-bash as the user's shell, on the real filesystem. Shared by bin/bash
// (a desktop `bash` stand-in under node) and the iOS Claude host, which runs
// `bash`/`sh` spawns in-process through it (hosts/ios/ClaudeHost/js/node.js).
// Commands just-bash lacks run as host processes through child_process.spawn
// (node: real processes; the iOS host: BerrryProcessAPI).
//
//   const shell = require('./jb-shell')(require('./build/jb.cjs'), { commandDirs, fetch });
//   const code = await shell.run(argv, { cwd, env, stdin, onOutput, signal, log });
//
// Optional host extras (both absent = the plain shell):
// - commandDirs: directories of `<name>.js` command modules, each registered
//   as the just-bash command <name> (before PATH and over a bundled command
//   of that name). A module is required on first use and exports
//     async function (args, io) -> exit status
//   (or { run(args, io) }). io: name, cwd, env (object), stdin (Buffer),
//   stdout/stderr ({ write(string | Uint8Array) }, streamed when the shell
//   streams), signal (AbortSignal), fetch (the host's, when given), and
//   exec(script, { cwd, stdin }) -> {exitCode, stdout, stderr} (a
//   subshell). The bare-metal host's `node`/`git` live there.
// - fetch: a WHATWG fetch. just-bash's own curl (and wget) is turned on,
//   going through it.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// just-bash's limits are sandbox guards; this is the user's own shell.
// Counts are effectively unbounded; time stays under setTimeout's 2^31 ms.
const BIG = 2 ** 50;
const executionLimits = {
  maxCommandCount: BIG, maxLoopIterations: BIG, maxAwkIterations: BIG,
  maxSedIterations: BIG, maxJqIterations: BIG, maxWorkUnits: BIG,
  maxOutputSize: BIG, maxExecutionTimeMs: 2_000_000_000,
  // One command's whole output is one JS string (V8 caps those near 2^29).
  maxArrayElements: 50_000_000, maxStringLength: 256 * 1024 * 1024,
};

// As in bash, -c only says the first non-option argument is the script:
// options may follow it (Claude Code runs `bash -c -l SCRIPT`).
function parseArgs(args) {
  args = [...args];
  let script = null, file = null, command = false, stdin = false, version = false, name = 'bash';
  const positional = [];
  while (args.length) {
    const a = args.shift();
    if (a === '--') { if (args.length) name = file = args.shift(); positional.push(...args); break; }
    if (a === '--version') { version = true; break; }
    if (/^-[a-zA-Z]+$/.test(a) || /^--[a-z-]+$/.test(a)) {
      if (/^-[a-zA-Z]*c/.test(a)) command = true;
      if (/^-[a-zA-Z]*s/.test(a)) stdin = true; // bash -s ARGS: script on stdin
      continue;
    }
    // bash -c SCRIPT [NAME [ARGS]]: NAME is $0. bash FILE [ARGS]: FILE is $0.
    if (stdin && !command) { positional.push(a, ...args); break; }
    if (command) { script = a; if (args.length) name = args.shift(); } else name = file = a;
    positional.push(...args); break;
  }
  return { script, file, positional, version, name };
}

// `bash --version`: Claude Code checks its shell this way (1s timeout, stdin
// left open) and reads the version number from it.
const VERSION = 'GNU bash, version 5.2.37(1)-release (just-bash)\n';

// A file found on $PATH that is a shell script stays in just-bash; anything
// else (a binary, a python/node script, a command stub) is a host process.
function shellScript(file, stubDirs) {
  if (stubDirs.includes(path.dirname(file))) return false;
  try {
    const fd = fs.openSync(file, 'r'), head = Buffer.alloc(128);
    const n = fs.readSync(fd, head, 0, 128, 0); fs.closeSync(fd);
    const text = head.subarray(0, n).toString('latin1');
    if (!text.startsWith('#!')) return !text.includes('\0');
    return /^#!\s*\S*\/(env\s+)?(ba|z|da)?sh\b/.test(text.split('\n')[0]);
  } catch { return true; }
}

// `tail -f`/`-F`: the bundled tail has no follow mode, and the iOS host's tail
// cannot be stopped while it waits (its cancel is cooperative: it only notices
// when it next writes). This follows the file in JS behind the same interface
// as a spawned child, so a pipeline, `&` and kill all work. Line counts
// (-n N, -n +N, -N), -F/--retry and -q; anything else (-c) goes to the host.
const FOLLOW_MS = 250;
function followArgs(args) {
  let lines = 10, fromStart = false, follow = false, retry = false, quiet = false;
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { files.push(...args.slice(i + 1)); break; }
    if (a === '--follow' || a.startsWith('--follow=')) { follow = true; continue; }
    if (a === '--retry') { retry = true; continue; }
    if (a === '-q' || a === '--quiet' || a === '--silent') { quiet = true; continue; }
    let m = /^(?:-n|--lines=?)(\+?)(\d*)$/.exec(a);
    if (m) {
      let v = m[2] ? m[1] + m[2] : null;
      if (v === null) { if (m[1]) v = '+'; if (++i >= args.length) return null; v = (v || '') + args[i]; }
      const n = /^(\+?)(\d+)$/.exec(v);
      if (!n) return null;
      fromStart = !!n[1]; lines = Number(n[2]);
      continue;
    }
    m = /^-([a-zA-Z0-9]+)$/.exec(a);
    if (m) {
      const num = /^(\d+)(.*)$/.exec(m[1]);
      let flags = m[1];
      if (num) { lines = Number(num[1]); flags = num[2]; }
      // A cluster ending in n takes the count from the next word (-fn 5).
      if (flags.endsWith('n')) {
        const n = /^(\+?)(\d+)$/.exec(args[++i] ?? '');
        if (!n) return null;
        fromStart = !!n[1]; lines = Number(n[2]);
        flags = flags.slice(0, -1);
      }
      for (const f of flags) {
        if (f === 'f') follow = true;
        else if (f === 'F') { follow = true; retry = true; }
        else if (f === 'q') quiet = true;
        else return null;
      }
      continue;
    }
    if (a.startsWith('-') && a !== '-') return null;
    files.push(a);
  }
  if (!follow || !files.length || files.includes('-')) return null;
  return { lines, fromStart, retry, quiet, files };
}

function lastLines(buf, n, fromStart) {
  if (fromStart) {
    let at = 0;
    for (let k = 1; k < n && at < buf.length; k++) { const j = buf.indexOf(10, at); if (j < 0) return buf.subarray(buf.length); at = j + 1; }
    return buf.subarray(at);
  }
  if (n === 0) return buf.subarray(buf.length);
  let end = buf.length;
  if (end && buf[end - 1] === 10) end--;
  let at = end;
  for (let k = 0; k < n; k++) { const j = buf.lastIndexOf(10, at - 1); if (j < 0) return buf; at = j; }
  return buf.subarray(at + 1);
}

function followChild(opt, cwd) {
  const EventEmitter = require('events');
  const child = new EventEmitter();
  const out = new EventEmitter(), err = new EventEmitter(), stdin = new EventEmitter();
  let paused = false, pending = [], timer = null, done = false;
  const push = (d) => { if (!d.length || done) return; if (paused) pending.push(d); else out.emit('data', d); };
  out.pause = () => { paused = true; return out; };
  out.resume = () => { paused = false; const p = pending; pending = []; for (const d of p) out.emit('data', d); return out; };
  out.isPaused = () => paused;
  out.destroy = () => { pending = []; paused = true; };
  stdin.write = () => true; stdin.end = () => {}; stdin.writableEnded = true;
  child.stdout = out; child.stderr = err; child.stdin = stdin;
  const multi = opt.files.length > 1 && !opt.quiet;
  let last = -1;
  const header = (i) => { if (multi && last !== i) { push(Buffer.from(`${last === -1 ? '' : '\n'}==> ${opt.files[i]} <==\n`)); last = i; } };
  const state = opt.files.map((f) => ({ path: path.resolve(cwd, f), offset: 0, ino: null, missing: false }));
  const opened = [];
  state.forEach((st, i) => {
    try {
      const data = fs.readFileSync(st.path);
      st.ino = fs.statSync(st.path).ino; st.offset = data.length;
      opened.push([i, lastLines(data, opt.lines, opt.fromStart)]);
    } catch {
      st.missing = true;
      opened.push([i, null]);
    }
  });
  // The caller attaches its listeners after this returns.
  setImmediate(() => {
    for (const [i, data] of opened) {
      if (data) { header(i); push(data); }
      else err.emit('data', Buffer.from(`tail: cannot open '${opt.files[i]}' for reading: No such file or directory\n`));
    }
  });
  const poll = () => {
    if (done || paused) return;
    state.forEach((st, i) => {
      let s;
      try { s = fs.statSync(st.path); } catch { st.missing = true; return; }
      // Replaced (log rotation, -F) or truncated: start over from the top.
      if ((opt.retry && st.ino !== null && s.ino !== st.ino) || s.size < st.offset || st.missing) {
        st.offset = 0; st.ino = s.ino; st.missing = false;
      }
      if (s.size <= st.offset) return;
      const fd = fs.openSync(st.path, 'r');
      try {
        const buf = Buffer.alloc(Math.min(s.size - st.offset, 1 << 20));
        const n = fs.readSync(fd, buf, 0, buf.length, st.offset);
        st.offset += n;
        header(i); push(buf.subarray(0, n));
      } finally { fs.closeSync(fd); }
    });
  };
  if (!opt.retry && state.every((st) => st.missing)) {
    setImmediate(() => setImmediate(() => { done = true; child.emit('close', 1, null); }));
  } else {
    timer = setInterval(poll, FOLLOW_MS);
  }
  child.kill = (sig = 'SIGTERM') => {
    if (done) return false;
    done = true; clearInterval(timer);
    setImmediate(() => child.emit('close', null, sig));
    return true;
  };
  return child;
}

// A host program, or the JS follower for `tail -f`.
function start(file, args, opts) {
  const follow = path.basename(file) === 'tail' ? followArgs(args) : null;
  return follow ? followChild(follow, opts.cwd) : spawn(file, args, opts);
}

// `<name>.js` files of each directory, first directory wins.
function commandFiles(dirs) {
  const found = new Map();
  for (const dir of dirs || []) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const f of names.sort()) {
      const m = /^([A-Za-z0-9_][A-Za-z0-9_.+-]*)\.js$/.exec(f);
      if (m && !found.has(m[1])) found.set(m[1], path.join(dir, f));
    }
  }
  return found;
}

// A command module as a just-bash command. Output goes to the shell's
// stream when it has one (a top-level command), else back as the result.
function moduleCommand(jb, name, file, fetchFn) {
  return {
    name,
    trusted: true,
    async execute(args, c) {
      let mod;
      try {
        mod = require(file);
      } catch (e) {
        return { stdout: '', stderr: `${name}: ${e && e.message || e}\n`, exitCode: 126 };
      }
      const run = typeof mod === 'function' ? mod : mod && (mod.run || mod.default);
      if (typeof run !== 'function') return { stdout: '', stderr: `${name}: ${file} exports no command\n`, exitCode: 126 };
      const out = [], err = [];
      const sink = (which, list) => ({
        write(d) {
          if (d == null) return true;
          const b = typeof d === 'string' ? Buffer.from(d, 'utf8') : Buffer.isBuffer(d) ? d
            : d instanceof Uint8Array ? Buffer.from(d.buffer, d.byteOffset, d.byteLength) : Buffer.from(String(d));
          if (!b.length) return true;
          if (c.stream) {
            if (which === 'stdout') c.stream.write('stdout', b.toString('latin1'), 'bytes');
            else c.stream.write('stderr', b.toString('utf8'));
          } else list.push(b);
          return true;
        },
      });
      const env = c.exportedEnv ? { ...c.exportedEnv } : Object.fromEntries(c.env || []);
      const io = {
        name, cwd: c.cwd, env,
        stdin: Buffer.from(c.stdin || '', 'latin1'),
        stdout: sink('stdout', out), stderr: sink('stderr', err),
        signal: c.signal, fetch: fetchFn || null,
        exec: c.exec ? (script, o = {}) => c.exec(script, { cwd: o.cwd || c.cwd, stdin: o.stdin, env: o.env }) : null,
      };
      let code;
      try {
        code = await run(args, io);
      } catch (e) {
        io.stderr.write(`${name}: ${e && (e.stack || e.message) || e}\n`);
        code = 1;
      }
      return {
        ...jb.bytesOutput(jb.unsafeBytesFromLatin1(Buffer.concat(out).toString('latin1'))),
        stderr: Buffer.concat(err).toString('utf8'),
        exitCode: typeof code === 'number' ? code : code && typeof code.exitCode === 'number' ? code.exitCode : 0,
      };
    },
  };
}

// just-bash's SecureFetch on a WHATWG fetch (curl, wget). Redirects: the
// host follows them when asked (redirect 'follow'), else the 3xx comes back.
function secureFetch(fetchFn) {
  return async (url, o = {}) => {
    const headers = {};
    const h = o.headers;
    if (h && typeof h.forEach === 'function' && !(h instanceof Array)) h.forEach((v, k) => { headers[k] = v; });
    else Object.assign(headers, h || {});
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (o.signal) { if (o.signal.aborted) ac.abort(); else o.signal.addEventListener('abort', onAbort, { once: true }); }
    const timer = o.timeoutMs > 0 ? setTimeout(() => ac.abort(), o.timeoutMs) : null;
    try {
      const res = await fetchFn(url, {
        method: o.method || 'GET', headers, body: o.body,
        redirect: o.followRedirects ? 'follow' : 'manual', signal: ac.signal,
      });
      const body = new Uint8Array(await res.arrayBuffer());
      const out = {};
      res.headers.forEach((v, k) => { out[k.toLowerCase()] = v; });
      return { status: res.status, statusText: res.statusText || '', headers: out, body, url: res.url || url };
    } finally {
      if (timer) clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
    }
  };
}

module.exports = function create(jb, extra = {}) {
  const children = new Set();
  // Host extras: command modules and a fetch for curl (see the top).
  const commandMap = commandFiles(extra.commandDirs);
  const customCommands = [...commandMap].map(([name, file]) => moduleCommand(jb, name, file, extra.fetch));
  if (extra.fetch && !commandMap.has('curl')) {
    // -k/--insecure: accepted and ignored (the host's TLS always verifies),
    // so scripts written for real curl run.
    customCommands.push({
      name: 'curl',
      trusted: true,
      execute(args, c) {
        // (just-bash's short clusters take only flags without a value)
        const a = args.filter((x) => x !== '--insecure')
          .map((x) => /^-[sSfLIiOvGk]+$/.test(x) ? x.replace(/k/g, '') : x)
          .filter((x) => x !== '-');
        return c.origCommand(a);
      },
    });
  }
  const hostExtras = {
    ...(customCommands.length ? { customCommands } : {}),
    ...(extra.fetch ? { fetch: secureFetch(extra.fetch) } : {}),
  };
  // With host extras, commands write files through just-bash's fs: `-o
  // /dev/null` (curl) must work there as it does for a redirect.
  const BaseFs = Object.keys(hostExtras).length ? class extends jb.ReadWriteFs {
    async writeFile(p, d, o) { if (p === '/dev/null') return; return super.writeFile(p, d, o); }
    async appendFile(p, d, o) { if (p === '/dev/null') return; return super.appendFile(p, d, o); }
  } : jb.ReadWriteFs;

  // `exec -a NAME` reaches a command as JUST_BASH_EXEC_ARGV0 (multi-call
  // binaries: Claude Code runs itself as ugrep/bfs/rg by argv[0]). With a
  // stream (output not captured) chunks go out as they arrive.
  function runHost(file, args, c, log, extraEnv) {
    return new Promise((resolve) => {
      const name = path.basename(file);
      const env = { ...c.env, ...extraEnv?.(c) };
      const argv0 = env.JUST_BASH_EXEC_ARGV0;
      delete env.JUST_BASH_EXEC_ARGV0;
      log?.(`host ${name}${argv0 ? ` (argv0 ${argv0})` : ''}${c.stream ? ' stream' : ''} ${JSON.stringify(args).slice(0, 200)} cwd=${c.cwd}`);
      const child = start(file, args, { cwd: c.cwd, env, argv0, stdio: ['pipe', 'pipe', 'pipe'] });
      children.add(child);
      // A killed job (kill %1, kill $!) or shell aborts the signal.
      const onAbort = () => child.kill('SIGTERM');
      if (c.signal?.aborted) onAbort(); else c.signal?.addEventListener('abort', onAbort, { once: true });
      const out = [], err = [];
      child.stdout.on('data', (d) => c.stream ? c.stream.write('stdout', d.toString('latin1'), 'bytes') : out.push(d));
      child.stderr.on('data', (d) => c.stream ? c.stream.write('stderr', d.toString('utf8')) : err.push(d));
      child.stdin.on('error', () => {});
      child.stdin.end(Buffer.from(c.stdin, 'latin1'));
      const done = (r) => { children.delete(child); c.signal?.removeEventListener('abort', onAbort); resolve(r); };
      child.on('error', (e) => done({ stdout: '', stderr: `${name}: ${e.message}\n`, exitCode: 127 }));
      child.on('close', (code, sig) => done({
        ...jb.bytesOutput(jb.unsafeBytesFromLatin1(Buffer.concat(out).toString('latin1'))),
        stderr: Buffer.concat(err).toString('utf8'),
        exitCode: code ?? (sig ? 128 + (require('os').constants.signals[sig] || 15) : 1),
      }));
    });
  }

  // A pipeline of host programs runs as concurrent processes piped in JS
  // (the iOS host's spawn has no fd passing). A stage that exits closes the
  // pipe: its producer gets SIGPIPE (141), as with a kernel pipe.
  function runPipeline(paths, args, c, log, extraEnv) {
    return new Promise((resolve) => {
      const env = { ...c.env };
      delete env.JUST_BASH_EXEC_ARGV0;
      log?.(`pipeline ${paths.map((p, i) => [path.basename(p), ...args[i]].join(' ')).join(' | ').slice(0, 300)}`);
      const codes = new Array(paths.length).fill(null);
      const out = [], err = [];
      const lastIndex = paths.length - 1;
      // A stage's stdout goes to the next stage, the last one's to the shell.
      const emit = (i, d) => {
        if (i < lastIndex) {
          const next = procs[i + 1].stdin;
          if (codes[i + 1] !== null || next.writableEnded) return;
          // Backpressure: hold the producer until the consumer drains.
          if (!next.write(d) && !procs[i].stdout.isPaused()) {
            procs[i].stdout.pause();
            next.once('drain', () => procs[i].stdout.resume());
          }
        }
        else if (c.stream) c.stream.write('stdout', d.toString('latin1'), 'bytes');
        else out.push(d);
      };
      const shellErr = (d) => c.stream ? c.stream.write('stderr', d.toString('utf8')) : err.push(d);
      let open = paths.length;
      const procs = paths.map((file, i) => {
        const child = start(file, args[i], { cwd: c.cwd, env: { ...env, ...extraEnv?.(c, i) }, stdio: ['pipe', 'pipe', 'pipe'] });
        children.add(child);
        child.stdin.on('error', () => {});
        // stderr: the shell's, merged (2>&1), discarded or a file.
        const spec = c.stderr?.[i] ?? 'inherit';
        let fd = null;
        if (typeof spec === 'object') {
          try { fd = fs.openSync(spec.path, spec.append ? 'a' : 'w'); }
          catch (e) { shellErr(Buffer.from(`bash: ${spec.path}: ${e.message}\n`)); }
        }
        child.stderr.on('data', (d) => {
          if (spec === 'stdout') emit(i, d);
          else if (spec === 'inherit') shellErr(d);
          else if (fd !== null) fs.writeSync(fd, d);
        });
        child.stdout.on('data', (d) => emit(i, d));
        child.on('error', (e) => { shellErr(Buffer.from(`${path.basename(file)}: ${e.message}\n`)); });
        child.on('close', (code, sig) => {
          children.delete(child);
          if (fd !== null) fs.closeSync(fd);
          codes[i] = code ?? (sig ? 128 + (require('os').constants.signals[sig] || 15) : 127);
          if (i < lastIndex) procs[i + 1].stdin.end();
          // Downstream gone: the producer would die writing to the pipe.
          // Close our read end (a writer ignoring SIGPIPE, like python, then
          // gets EPIPE) and send the signal.
          if (i > 0 && codes[i - 1] === null) {
            procs[i - 1].stdout.destroy();
            procs[i - 1].kill('SIGPIPE');
          }
          if (--open === 0) {
            c.signal?.removeEventListener('abort', onAbort);
            resolve({ stdout: Buffer.concat(out).toString('latin1'), stderr: Buffer.concat(err).toString('utf8'), exitCodes: codes });
          }
        });
        return child;
      });
      procs[0].stdin.end();
      const onAbort = () => { for (const p of procs) p.kill('SIGTERM'); };
      if (c.signal?.aborted) onAbort(); else c.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Run `bash ARGS...`. opts: cwd, env (object), stdin (string, read as the
   * script when there is no -c/file), onOutput (OutputSink; omit to get the
   * output back), signal, log. Resolves to {exitCode, stdout, stderr}: what
   * was not streamed.
   */
  async function run(args, opts) {
    const { log } = opts;
    let { script, file, positional, version, name } = parseArgs(args);
    if (version) return { exitCode: 0, stdout: Buffer.from(VERSION), stderr: '' };
    if (script === null && file !== null) script = fs.readFileSync(path.resolve(opts.cwd, file), 'utf8');
    if (script === null) script = opts.stdin ?? '';
    const env = { ...opts.env };
    // Positional parameters reach a new shell as env "0", "#", "1"... (exec
    // exports only valid names, so they stay out of children's environments).
    const params = { 0: name, '#': String(positional.length) };
    positional.forEach((v, i) => { params[i + 1] = v; });
    const stubDirs = (env.JUST_BASH_HOST_DIRS || '').split(':').filter(Boolean);
    const bash = new jb.Bash({
      ...hostExtras,
      executionLimits,
      // A sandbox guard that freezes JS intrinsics while a script runs: in a
      // host process (the iOS Claude host) it would trip the host's own code.
      defenseInDepth: false,
      fs: new BaseFs({ root: '/', allowSymlinks: true }),
      cwd: opts.cwd,
      env,
      host: {
        registryFirst: true,
        // The bundled tail cannot follow: `tail -f` comes here (start()).
        preferHost: (name, a) => name === 'tail' && followArgs(a) !== null,
        backgroundJobs: true,
        runExternal: async (f, a, c) => shellScript(f, stubDirs) ? null : runHost(f, a, c, log),
        runPipeline: (paths) => paths.some((f) => shellScript(f, stubDirs)) ? null
          : (args, c) => runPipeline(paths, args, c, log),
      },
    });
    log?.(`exec ${JSON.stringify(script)}`);
    const r = await bash.exec(script, {
      cwd: opts.cwd, env: { ...env, ...params }, rawScript: true, onOutput: opts.onOutput, signal: opts.signal,
    });
    log?.(`exit ${r.exitCode} stderr=${JSON.stringify(r.stderr).slice(0, 300)}`);
    const bytes = jb.stdoutKind(r) === 'bytes';
    return { exitCode: r.exitCode, stdout: Buffer.from(r.stdout, bytes ? 'latin1' : 'utf8'), stderr: r.stderr };
  }

  /**
   * A persistent shell (the iOS terminal's, one per tab, see
   * jb-terminal.js): each exec continues from what the last one left
   * (variables, exports, cwd, functions, jobs).
   *   opts: cwd, env (all exported), hostPath(name) -> path|null (programs
   *   the host runs by name, whatever PATH says), spawnEnv(context) -> extra
   *   variables for a host process (context.terminal: it owns the terminal),
   *   log.
   * exec(script, {onOutput, signal}) -> {exitCode, stdout, stderr}.
   */
  function createShell(opts) {
    const { log } = opts;
    const stubDirs = (opts.hostDirs || []).filter(Boolean);
    // Let the host's event loop run between statements now and then: a
    // cancel must reach a loop of builtins that never awaits anything real.
    let lastYield = Date.now();
    const yieldToHost = () => {
      const now = Date.now();
      if (now - lastYield < 20) return null;
      return new Promise((resolve) => setTimeout(() => { lastYield = Date.now(); resolve(); }, 0));
    };
    const hostPath = (name) => opts.hostPath?.(name) ?? null;
    // Reading a FIFO would block the one JS thread every tab shares: refuse
    // it (`< fifo`), as the old terminal parser did.
    class TerminalFs extends BaseFs {
      async readFileBuffer(p) {
        let st = null;
        try { st = fs.statSync(p); } catch {}
        if (st && (st.isFIFO() || st.isSocket())) {
          const e = new Error(`${p}: only files and devices can be redirected`);
          e.shellMessage = 'only files and devices can be redirected';
          throw e;
        }
        return super.readFileBuffer(p);
      }
    }
    const bash = new jb.Bash({
      ...hostExtras,
      executionLimits,
      defenseInDepth: false,
      fs: new TerminalFs({ root: '/', allowSymlinks: true }),
      cwd: opts.cwd,
      env: { ...opts.env },
      host: {
        registryFirst: true,
        preferHost: (name, a) => hostPath(name) !== null || (name === 'tail' && followArgs(a) !== null),
        hostPath,
        yieldToHost,
        backgroundJobs: true,
        runExternal: async (f, a, c) => shellScript(f, stubDirs) ? null : runHost(f, a, c, log, opts.spawnEnv),
        runPipeline: (paths) => paths.some((f) => shellScript(f, stubDirs)) ? null
          : (args, c) => runPipeline(paths, args, c, log, opts.spawnEnv),
      },
    });
    // Everything the caller passed is the environment: exported.
    const exported = Object.keys(opts.env).filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).map((k) => `export ${k}`).join('\n');
    let ready = exported ? bash.exec(exported, { persistState: true, rawScript: true }) : Promise.resolve();
    async function exec(script, o = {}) {
      await ready;
      log?.(`exec ${JSON.stringify(script).slice(0, 300)}`);
      const r = await bash.exec(script, {
        rawScript: true, persistState: true, onOutput: o.onOutput, signal: o.signal, env: o.env,
      });
      log?.(`exit ${r.exitCode}`);
      const bytes = jb.stdoutKind(r) === 'bytes';
      return { exitCode: r.exitCode, stdout: Buffer.from(r.stdout, bytes ? 'latin1' : 'utf8'), stderr: r.stderr };
    }
    return {
      exec,
      cwd: () => bash.getCwd(),
      exportedEnv: () => bash.getExportedEnv(),
    };
  }

  /** Kill every host process the shell started (the shell itself is dying). */
  function killChildren(sig) { for (const c of children) c.kill(sig); return children.size; }

  return { run, killChildren, parseArgs, createShell };
};
