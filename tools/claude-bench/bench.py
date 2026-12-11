#!/usr/bin/env python3
"""A/B benchmark of Claude Code on the two JS hosts (same Mac, same bundle,
same staged JS layer): JavaScriptCore (hosts/ios/ClaudeHost via the macOS
harness tools/ios/claude-host-mac.m) and QuickJS (engine/claude_host,
claude-qjs). Never talks to the real API: a local mock (mock-api.mjs) and a
fake key, fresh temp HOME per run.

  python3 -I tools/claude-bench/bench.py --work DIR --cli-js cli.js \
      --cli-qbc cli.qbc --cli-chunks cli.chunks --host-dir HOST \
      --jsc BIN --qjs BIN [--runs 5] [--configs a,b] [--phases load,session]
      [--cli-qbc-rom cli-rom.qbc] [--mem]

tools/claude-bench/run.sh builds the inputs and calls this. Prints one
table (best / median over runs) and writes DIR/results.json.

load:    `claude --version` with --timing: time to evaluate the bundle
         ("cli.js top level done"), wall + CPU of the process, peak RSS.
session: interactive `claude` under a pty: time to the prompt, one prompt
         round trip (BENCHPING -> BENCH_PONG on screen), one Bash tool call
         through just-bash (mock tool_use `ls | wc -l`; tool_use sent ->
         tool_result request received, from the mock's clock), peak RSS.

--memstats (qjs configs): CLAUDE_QJS_MEMSTATS=<file> and a SIGUSR1 heap
snapshot (engine/claude_host/claude_host.c memstats_dump) at the prompt, after
the round trip and after the Bash turn; "top level done" is taken by the host.
The snapshots land in the run's result as mem.<label>; the Bash-turn one is
also flattened to js_heap_mb (after GC), js_heap_pre_gc_mb, anon_mb (macOS
footprint / Linux RssAnon) and file_mb (resident file-backed: macOS external,
Linux RssFile; a mapped .qbc is here) so they get medians.
--qbc NAME=PATH (repeatable): one more qjs config running that cli.qbc (strip
level comparisons; a NAME ending in -mmap runs it with CLAUDE_QBC_MMAP=1).
The prompt snapshot is flattened too: prompt_js_heap_mb, prompt_anon_mb,
prompt_file_mb. --qjs-x BIN: a claude-qjs built with
quickjs-exec-stats.patch for config names ending in -x.
--node-dir DIR: config "node" (node + agents/claude-node launch.cjs/bun-shim.js over a
copy of the unpacked bundle/ in DIR). --load-cmd=--help: the load phase runs --help
(node answers --version without loading the bundle). qjs load rows also carry
parse_ms / toplevel_run_ms (sums of the host's per-chunk --timing lines) and qjs
session rows top_level_ms (bundle evaluated; the rest of tui_ms is the entry).
qjs-rom / qjs-rom-mmap: a .qbc compiled with --rom (--cli-qbc-rom), read
         into the heap / mapped and run in place (CLAUDE_QBC_MMAP=1).
"""
import argparse, fcntl, json, os, re, select, shutil, signal, statistics, struct, subprocess, sys, termios, time

ANSI = re.compile(rb'\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHMc]')
READY = re.compile(r'\u276f|for shortcuts')
FAKE_KEY = 'sk-ant-bench-not-a-real-key'


def configs(a):
    q = [a.qjs, '--host-dir', a.host_dir]
    j = [a.jsc, '--host-dir', a.host_dir]
    cf = {
        'jsc-jit': (j + ['--cli', a.cli_js], {}),
        'jsc-nodfg': (j + ['--cli', a.cli_js], {'JSC_useDFGJIT': 'false'}),
        'jsc-nojit': (j + ['--cli', a.cli_js], {'JSC_useJIT': 'false'}),
        'qjs-qbc': (q + ['--cli', a.cli_qbc], {}),
        'qjs-src': (q + ['--cli', a.cli_chunks], {}),
        'qjs-rom': (q + ['--cli', a.cli_qbc_rom or a.cli_qbc], {}),
        'qjs-rom-mmap': (q + ['--cli', a.cli_qbc_rom or a.cli_qbc], {'CLAUDE_QBC_MMAP': '1'}),
    }
    if a.node_dir:
        # node 24 + the Android launcher (agents/claude-node: launch.cjs, bun-shim.js) over an
        # unpacked bundle/ in NODE_DIR (a copy: launch.cjs rewrites it in place on first run)
        cf['node'] = ([shutil.which('node'), '-r', os.path.join(a.node_dir, 'bun-shim.js'), os.path.join(a.node_dir, 'launch.cjs')], {})
    for x in a.qbc:
        n, path = x.split('=', 1)
        b = a.qjs_x if n.endswith('-x') and a.qjs_x else a.qjs
        # a name ending in -mmap runs a --rom .qbc in place (CLAUDE_QBC_MMAP=1)
        cf[n] = ([b, '--host-dir', a.host_dir, '--cli', path], {'CLAUDE_QBC_MMAP': '1'} if n.endswith('-mmap') else {})
    return cf


def mem_snap(pty, path, label, want):
    # SIGUSR1 -> one JSON line in path; wait for it (the host takes it on its
    # next loop turn), keep pumping the pty so the TUI never blocks on output
    os.kill(pty.p.pid, signal.SIGUSR1)
    end = time.monotonic() + 30
    while time.monotonic() < end:
        rows = events(path)
        if len(rows) >= want:
            rows[want - 1]['label'] = label
            return rows[want - 1]
        pty.pump(0.05)
    return None


def fresh_home(a, tag):
    home = os.path.join(a.work, 'homes', tag)
    subprocess.run(['rm', '-rf', home], check=True)
    os.makedirs(os.path.join(home, '.claude'))
    cwd = os.path.realpath(os.path.join(a.work, 'proj'))
    with open(os.path.join(home, '.claude.json'), 'w') as f:
        json.dump({'hasCompletedOnboarding': True, 'theme': 'dark', 'numStartups': 5, 'autoUpdates': False,
                   'lastReleaseNotesSeen': '99.0.0', 'hasSeenTasksHint': True, 'hasSeenAutoDefaultNudge': True,
                   'projects': {cwd: {'hasTrustDialogAccepted': True, 'hasCompletedProjectOnboarding': True,
                                      'allowedTools': []}},
                   'customApiKeyResponses': {'approved': [FAKE_KEY[-20:]], 'rejected': []}}, f)
    with open(os.path.join(home, '.claude', 'settings.json'), 'w') as f:
        json.dump({'permissions': {'allow': ['Bash'], 'defaultMode': 'default'}}, f)
    return home


def env_for(a, home, extra):
    e = {'HOME': home, 'PATH': os.path.join(a.work, 'emptybin'), 'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8',
         'USER': 'bench', 'SHELL': '/bin/bash', 'TMPDIR': os.path.join(a.work, 'tmp'),
         'ANTHROPIC_BASE_URL': 'http://127.0.0.1:%d' % a.port, 'ANTHROPIC_API_KEY': FAKE_KEY,
         'DISABLE_AUTOUPDATER': '1', 'DISABLE_TELEMETRY': '1', 'DISABLE_ERROR_REPORTING': '1',
         'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1'}
    e.update(extra)
    return e


def reap(pid, deadline):
    while True:
        r = os.wait4(pid, os.WNOHANG)
        if r[0]:
            return r
        if time.monotonic() > deadline:
            os.kill(pid, signal.SIGKILL)
            return os.wait4(pid, 0)
        select.select([], [], [], 0.05)


def run_load(a, name, argv, extra, i):
    home = fresh_home(a, '%s-load-%d' % (name, i))
    cmd = argv + ([] if name == 'node' else ['--timing', '--']) + [a.load_cmd]
    t0 = time.monotonic()
    p = subprocess.Popen(cmd, env=env_for(a, home, extra), cwd=os.path.join(a.work, 'proj'),
                         stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    out, err = p.stdout.read(), p.stderr.read()
    _, status, ru = reap(p.pid, time.monotonic() + 300)
    wall = time.monotonic() - t0
    m = re.findall(rb'top level done t=(\d+)ms', err)
    c = re.findall(rb'compiled t=(\d+)ms', err)
    if (b'Claude Code' if a.load_cmd == '--version' else b'Usage:') not in out:
        print('  %s load %d failed: %r %r' % (name, i, out[-200:], err[-400:]), file=sys.stderr)
        return None
    # --timing per-chunk lines: "compile N ms, run M ms" (source) or "read N ms, run M ms" (bytecode)
    ch = [(int(x), int(y)) for x, y in re.findall(rb'(?:compile|read) (\d+) ms, run (\d+) ms', err)]
    return {'eval_ms': int(m[-1]) if m else None, 'compiled_ms': int(c[-1]) if c else None, 'wall_ms': wall * 1000,
            'parse_ms': sum(x for x, _ in ch) if ch else None, 'toplevel_run_ms': sum(y for _, y in ch) if ch else None,
            'cpu_ms': (ru.ru_utime + ru.ru_stime) * 1000, 'rss_mb': ru.ru_maxrss / 1048576}


class Pty:
    def __init__(self, cmd, env, cwd, log):
        self.master, slave = os.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
        self.p = subprocess.Popen(cmd, env=env, cwd=cwd, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        self.buf = b''
        self.first = None  # monotonic time of the first output byte
        self.log = open(log, 'wb', buffering=0)

    def pump(self, timeout):
        r, _, _ = select.select([self.master], [], [], timeout)
        if r:
            try:
                d = os.read(self.master, 65536)
            except OSError:
                d = b''
            if d and self.first is None:
                self.first = time.monotonic()
            self.buf += d
            self.log.write(d)
            return len(d) > 0
        return True

    def text(self, start=0):
        return ANSI.sub(b'', self.buf[start:]).decode('utf-8', 'replace')

    def wait_for(self, pat, timeout, start=0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if re.search(pat, self.text(start)):
                return time.monotonic()
            if not self.pump(0.02):
                return None
        return None

    def write(self, s):
        os.write(self.master, s.encode())


def cpu_ms(pid):
    # CPU time so far of a live child (ps TIME, 10 ms resolution): robust
    # against a loaded machine, unlike wall time
    out = subprocess.run(['ps', '-o', 'time=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()
    sec = 0.0
    for part in out.split(':'):
        sec = sec * 60 + float(part)
    return sec * 1000


def events(path):
    try:
        with open(path) as f:
            return [json.loads(l) for l in f if l.strip()]
    except FileNotFoundError:
        return []



def run_session(a, name, argv, extra, i):
    tag = '%s-session-%d' % (name, i)
    home = fresh_home(a, tag)
    if a.memstats and name.startswith('qjs'):
        extra = dict(extra, CLAUDE_QJS_MEMSTATS=os.path.join(a.work, 'logs', tag + '.mem.jsonl'))
        open(extra['CLAUDE_QJS_MEMSTATS'], 'w').close()
    evpath = os.path.join(a.work, 'events.jsonl')
    open(evpath, 'w').close()
    t0 = time.monotonic()
    # qjs: --timing puts the host's "[claude-host] ... t=Nms" lines on the pty
    # before the TUI draws: top_level_ms = bundle evaluated, the rest of tui_ms is
    # the entry (settings, git, Ink's first render)
    pty = Pty(argv + ([] if name == 'node' else ['--timing', '--']), env_for(a, home, extra), os.path.join(a.work, 'proj'), os.path.join(a.work, 'logs', tag + '.log'))
    res = {}
    mem = extra.get('CLAUDE_QJS_MEMSTATS')
    snaps = {}
    try:
        t = pty.wait_for(READY, 180)
        if t is None:
            raise RuntimeError('no prompt')
        res['tui_ms'] = (t - t0) * 1000
        if pty.first is not None and name == 'node':  # qjs's first bytes are the --timing lines
            res['first_out_ms'] = (pty.first - t0) * 1000
        m = re.search(r'top level done t=(\d+)ms', pty.text())
        if m:
            res['top_level_ms'] = int(m.group(1))
        res['tui_cpu_ms'] = cpu_ms(pty.p.pid)
        # let startup side work settle a little (still pumping output)
        pty.wait_for(r'$^', 2.0)
        if mem:
            snaps['prompt'] = mem_snap(pty, mem, 'prompt', len(events(mem)) + 1)
        mark = len(pty.buf)
        pty.write('BENCHPING')
        pty.wait_for(r'BENCHPING', 10, mark)
        mark = len(pty.buf)
        c1 = cpu_ms(pty.p.pid)
        t1 = time.monotonic()
        pty.write('\r')
        t = pty.wait_for(r'BENCH_PONG', 120, mark)
        if t is None:
            raise RuntimeError('no pong')
        res['roundtrip_ms'] = (t - t1) * 1000
        res['roundtrip_cpu_ms'] = cpu_ms(pty.p.pid) - c1
        pty.wait_for(r'$^', 0.5)
        if mem:
            snaps['roundtrip'] = mem_snap(pty, mem, 'roundtrip', len(events(mem)) + 1)
        mark = len(pty.buf)
        pty.write('BENCHBASH')
        pty.wait_for(r'BENCHBASH', 10, mark)
        mark = len(pty.buf)
        c1 = cpu_ms(pty.p.pid)
        t1 = time.monotonic()
        pty.write('\r')
        t = pty.wait_for(r'BENCH_TOOL_DONE', 180, mark)
        if t is None:
            raise RuntimeError('no tool result')
        res['tool_turn_ms'] = (t - t1) * 1000
        res['tool_turn_cpu_ms'] = cpu_ms(pty.p.pid) - c1
        ev = events(evpath)
        sent = [e['t'] for e in ev if e['ev'] == 'sent' and e['kind'] == 'tool_use']
        got = [e['t'] for e in ev if e['ev'] == 'req' and e['kind'] == 'tool_result']
        if sent and got:
            res['tool_ms'] = got[0] - sent[0]
        m = re.search(r'BENCH_TOOL_DONE\s*(\d+)', pty.text(mark))
        res['tool_out'] = m.group(1) if m else None
        if mem:
            pty.wait_for(r'$^', 0.5)
            snaps['bash'] = mem_snap(pty, mem, 'bash', len(events(mem)) + 1)
            top = [r for r in events(mem) if r.get('label') == 'top_level_done']
            if top:
                snaps['top'] = top[0]
            res['mem'] = snaps
            b = snaps.get('bash') or {}
            for k, src in (('js_heap_mb', 'malloc_size'), ('js_heap_pre_gc_mb', 'malloc_pre_gc'),
                           ('anon_mb', 'rss_anon'), ('file_mb', 'rss_file')):
                if isinstance(b.get(src), (int, float)) and b[src] >= 0:
                    res[k] = b[src] / 1048576
            p = snaps.get('prompt') or {}
            for k, src in (('prompt_js_heap_mb', 'malloc_size'), ('prompt_anon_mb', 'rss_anon'), ('prompt_file_mb', 'rss_file')):
                if isinstance(p.get(src), (int, float)) and p[src] >= 0:
                    res[k] = p[src] / 1048576
    except RuntimeError as e:
        print('  %s: %s (log %s)' % (tag, e, pty.log.name), file=sys.stderr)
        res = None
    pty.write('\x03')
    pty.wait_for(r'$^', 0.3)
    pty.write('\x03')
    end = time.monotonic() + 10
    w = os.wait4(pty.p.pid, os.WNOHANG)
    while not w[0] and time.monotonic() < end:
        pty.pump(0.05)
        w = os.wait4(pty.p.pid, os.WNOHANG)
    _, status, ru = w if w[0] else reap(pty.p.pid, time.monotonic())
    pty.log.close()
    os.close(pty.master)
    if res is not None:
        res['rss_mb'] = ru.ru_maxrss / 1048576
        res['cpu_ms'] = (ru.ru_utime + ru.ru_stime) * 1000
    return res


def summarize(rows):
    out = {}
    for k in sorted({k for r in rows for k, v in r.items() if isinstance(v, (int, float)) and v is not None}):
        vs = [r[k] for r in rows if isinstance(r.get(k), (int, float))]
        if vs:
            out[k] = {'best': min(vs), 'median': statistics.median(vs), 'n': len(vs)}
    return out


def main():
    ap = argparse.ArgumentParser()
    for k in ('work', 'cli-js', 'cli-qbc', 'cli-chunks', 'host-dir', 'jsc', 'qjs'):
        ap.add_argument('--' + k, required=True)
    ap.add_argument('--cli-qbc-rom')
    ap.add_argument('--runs', type=int, default=5)
    ap.add_argument('--port', type=int, default=18791)
    ap.add_argument('--configs', default='jsc-jit,jsc-nojit,qjs-qbc,qjs-src')
    ap.add_argument('--phases', default='load,session')
    ap.add_argument('--session-configs', default='jsc-jit,jsc-nojit,qjs-qbc')
    ap.add_argument('--memstats', action='store_true')
    ap.add_argument('--qbc', action='append', default=[])
    ap.add_argument('--qjs-x')
    ap.add_argument('--node-dir', help='config "node": node + agents/claude-node launcher over NODE_DIR/bundle')
    ap.add_argument('--load-cmd', default='--version', help='load phase command: --version or --help')
    a = ap.parse_args()
    for d in ('proj', 'emptybin', 'logs', 'homes', 'tmp'):
        os.makedirs(os.path.join(a.work, d), exist_ok=True)
    for n in range(7):
        open(os.path.join(a.work, 'proj', 'file%d.txt' % n), 'w').close()
    cf = configs(a)
    mock = subprocess.Popen(['node', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'mock-api.mjs')],
                            env={'PORT': str(a.port), 'EVENTS': os.path.join(a.work, 'events.jsonl'), 'PATH': os.environ['PATH'],
                                 'BASH_CMD': os.environ.get('BASH_CMD', 'ls | wc -l')},
                            stderr=subprocess.PIPE)
    mock.stderr.readline()
    results = {}
    try:
        phases = a.phases.split(',')
        names = a.configs.split(',')
        # interleave configs run by run so machine load drifts hit all alike
        for i in range(a.runs):
            for name in names:
                argv, extra = cf[name]
                if a.memstats:
                    print('uptime  %s' % subprocess.run(['uptime'], capture_output=True, text=True).stdout.strip(), flush=True)
                if 'load' in phases:
                    r = run_load(a, name, argv, extra, i)
                    results.setdefault(name, {}).setdefault('load', []).append(r)
                    print('load    %-10s %d %s' % (name, i, r), flush=True)
                if 'session' in phases and name in a.session_configs.split(','):
                    r = run_session(a, name, argv, extra, i)
                    results.setdefault(name, {}).setdefault('session', []).append(r)
                    print('session %-10s %d %s' % (name, i, r), flush=True)
    finally:
        os.kill(mock.pid, signal.SIGTERM)
        mock.wait()
    summary = {n: {ph: summarize([r for r in rows if r]) for ph, rows in v.items()} for n, v in results.items()}
    with open(os.path.join(a.work, 'results.json'), 'w') as f:
        json.dump({'runs': results, 'summary': summary}, f, indent=1)
    print()
    for n, v in summary.items():
        for ph, s in v.items():
            print('%-10s %-8s ' % (n, ph) + '  '.join('%s %.0f/%.0f' % (k, x['best'], x['median']) for k, x in s.items()))


if __name__ == '__main__':
    main()
