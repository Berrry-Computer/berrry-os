'use strict';
// The iOS terminal's shell (the default; BERRRY_TERMINAL_SHELL=legacy opts out): one JS context
// for every tab, run by the app's node host (hosts/ios/CommandShell.m), with a
// persistent just-bash per tab. Line editing, history and the prompt stay in
// TerminalSession; this runs the lines.
//
// Control (stdin, native -> JS) and replies (stdout, JS -> native) are JSON
// lines:
//   {op:"open", tab, cwd, env, hostDirs, interactive}   new tab shell
//   {op:"run", tab, id, line, out, err, columns, rows}  out/err: descriptors
//   {op:"cancel", id}                                   Ctrl-C
//   {op:"close", tab}
//   <- {op:"ready"}  <- {op:"done", id, status, cwd, env}
// Host programs go out through child_process.spawn with BERRRY_SHELL_TAB
// (and BERRRY_SHELL_TTY when the command owns the terminal) added, which the
// native process API reads and strips.
const fs = require('fs');
const path = require('path');
const jb = require('./jb.cjs');
const makeShell = require('./jb-shell.js');

// Commands that run other commands, or that just-bash does better in
// process, stay in just-bash even when a native one of the same name exists.
const KEEP = new Set(['bash', 'sh', 'env', 'xargs', 'timeout', 'time', 'nohup', 'nice', 'which', 'find',
  'sleep', 'yes', 'seq', 'true', 'false', 'echo', 'printf', 'test', '[', 'pwd', 'command', 'type', 'exec']);
// Commands ios_system has but a shell runs itself, as functions.
const PRELUDE = [
  'setenv() { if [ $# -eq 0 ]; then env; else export "$1=${2-}"; fi; }',
  'unsetenv() { unset "$@"; }',
].join('\n');

const tabs = new Map();   // tab -> {shell, lib, sink, buffered}
const lines = new Map();  // id -> {controller}
const log = process.env.BERRRY_SHELL_TRACE ? (s) => { try { fs.writeSync(2, `[jb-terminal] ${s.slice(0, 500)}\n`); } catch {} } : undefined;

function reply(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

function write(fd, data) {
  if (fd == null || !data.length) return;
  try { fs.writeSync(fd, data); } catch (e) { log?.(`write ${fd}: ${e.message}`); }
}

function openTab(m) {
  const hostDirs = m.hostDirs || [];
  const lib = makeShell(jb);
  const tab = { lib, out: null, err: null, pending: [] };
  // Output of a background job while no line runs waits for the next line.
  const emit = (stream, buf) => {
    const fd = stream === 'stdout' ? tab.out : tab.err;
    if (fd != null) write(fd, buf);
    else if (tab.pending.length < 1024) tab.pending.push([stream, buf]);
  };
  tab.sink = { write: (stream, data, kind) => emit(stream, Buffer.from(data, kind === 'bytes' ? 'latin1' : 'utf8')) };
  tab.emit = emit;
  tab.shell = lib.createShell({
    cwd: m.cwd, env: m.env || {}, hostDirs, log,
    hostPath: (name) => {
      if (KEEP.has(name) || name.includes('/')) return null;
      for (const dir of hostDirs) {
        const p = path.join(dir, name);
        try { if (fs.statSync(p).isFile()) return p; } catch {}
      }
      return null;
    },
    // c.terminal: a lone command owning the terminal. c.terminalInput with
    // stage 0: the first stage of a pipeline reads the terminal.
    spawnEnv: (c, stage) => {
      const env = { BERRRY_SHELL_TAB: String(m.tab) };
      if (m.interactive && c.terminal) env.BERRRY_SHELL_TTY = '1';
      if (m.interactive && c.terminalInput && stage === 0) env.BERRRY_SHELL_STDIN = '1';
      return env;
    },
  });
  tab.ready = tab.shell.exec(PRELUDE).catch(() => {});
  tabs.set(m.tab, tab);
}

async function runLine(m) {
  const tab = tabs.get(m.tab);
  const controller = new AbortController();
  lines.set(m.id, { controller });
  let status = 1;
  try {
    if (!tab) throw new Error(`no shell for tab ${m.tab}`);
    await tab.ready;
    tab.out = m.out; tab.err = m.err;
    const pending = tab.pending; tab.pending = [];
    for (const [stream, buf] of pending) tab.emit(stream, buf);
    const env = {};
    if (m.columns) env.COLUMNS = String(m.columns);
    if (m.rows) env.LINES = String(m.rows);
    const r = await tab.shell.exec(m.line, { onOutput: tab.sink, signal: controller.signal, env });
    write(m.out, r.stdout);
    if (r.stderr) write(m.err, Buffer.from(r.stderr));
    status = controller.signal.aborted ? 130 : r.exitCode;
  } catch (e) {
    write(m.err, Buffer.from(`bash: ${e && e.message || e}\n`));
    status = controller.signal.aborted ? 130 : 1;
  } finally {
    if (tab) { tab.out = null; tab.err = null; }
    lines.delete(m.id);
  }
  const done = { op: 'done', id: m.id, status };
  if (tab) {
    done.cwd = tab.shell.cwd();
    const env = tab.shell.exportedEnv();
    delete env.BERRRY_SHELL_TAB; delete env.BERRRY_SHELL_TTY; delete env.BERRRY_SHELL_STDIN;
    done.env = env;
  }
  reply(done);
}

function handle(m) {
  log?.(`control ${JSON.stringify(m).slice(0, 300)}`);
  if (m.op === 'open') openTab(m);
  else if (m.op === 'run') runLine(m);
  else if (m.op === 'cancel') lines.get(m.id)?.controller.abort();
  else if (m.op === 'close') {
    const tab = tabs.get(m.tab);
    if (tab) { tab.lib.killChildren('SIGTERM'); tabs.delete(m.tab); }
  }
}

let partial = '';
process.stdin.on('data', (d) => {
  partial += d.toString('utf8');
  let nl;
  while ((nl = partial.indexOf('\n')) >= 0) {
    const text = partial.slice(0, nl); partial = partial.slice(nl + 1);
    if (!text.trim()) continue;
    let m;
    try { m = JSON.parse(text); } catch (e) { log?.(`bad control ${text.slice(0, 100)}`); continue; }
    try { handle(m); } catch (e) { log?.(`control failed: ${e && e.stack || e}`); }
  }
});
process.stdin.on('end', () => {
  for (const tab of tabs.values()) tab.lib.killChildren('SIGTERM');
  process.exit(0);
});
reply({ op: 'ready' });
