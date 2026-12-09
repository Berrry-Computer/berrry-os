#!/usr/bin/env python3
"""Scripted Claude Code sessions on claude-qjs against the local mock
(mock-api.mjs, fake key, fresh temp HOME per scenario). Two uses:

  trace:   a --trace bundle (flatten-claude-bundle.mjs --trace) run with
           CLAUDE_HOST_PROFILE; the union of every profile's `esm` list is
           the hot set for --split (docs/baremetal-claude.md, "Hot/cold split").
  check:   a split bundle: every scenario must still pass; the profiles'
           `coldInits`/`cold` say whether the cold file was loaded.
Timing and heap numbers: bench.py --memstats --qbc NAME=PATH.

  python3 -I tools/claude-bench/sessions.py --work DIR --qjs BIN --host-dir HOST \\
      --config NAME=CLI[:K=V,...] [--config ...] [--scenarios a,b] [--profile] [--runs N]

Scenarios: version print prompt ping bash edit slash resume (the default), and
mcplist (`claude mcp list`: outside the trace, so it forces the cold file).
"""
import argparse, glob, json, os, re, signal, subprocess, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bench  # noqa: E402

SLASH = ['/help', '/status', '/model', '/config', '/context', '/cost', '/memory', '/permissions', '/agents', '/mcp']


def settings(home, cwd):
    with open(os.path.join(home, '.claude', 'settings.json'), 'w') as f:
        json.dump({'permissions': {'allow': ['Bash', 'Read', 'Edit', 'Write'], 'defaultMode': 'default'}}, f)


def start(a, name, argv, extra, tag, args):
    home = bench.fresh_home(a, tag)
    settings(home, os.path.join(a.work, 'proj'))
    env = bench.env_for(a, home, extra)
    if a.profile:
        env['CLAUDE_HOST_PROFILE'] = os.path.join(a.work, 'prof', tag + '.json')
    return home, env


def interactive(a, argv, env, tag, args=()):
    return bench.Pty(argv + ['--'] + list(args), env, os.path.join(a.work, 'proj'), os.path.join(a.work, 'logs', tag + '.log'))


def turn(pty, text, want, timeout=120):
    pty.wait_for(r'$^', 0.5)
    mark = len(pty.buf)
    pty.write(text)
    pty.wait_for(re.escape(text[:8]), 10, mark)
    mark = len(pty.buf)
    pty.write('\r')
    if pty.wait_for(want, timeout, mark) is None:
        raise RuntimeError('no %s after %s' % (want, text))
    return pty.text(mark)


def finish(pty):
    pty.write('\x03')
    pty.wait_for(r'$^', 0.3)
    pty.write('\x03')
    end = time.monotonic() + 15
    w = os.wait4(pty.p.pid, os.WNOHANG)
    while not w[0] and time.monotonic() < end:
        pty.pump(0.05)
        w = os.wait4(pty.p.pid, os.WNOHANG)
    if not w[0]:
        w = bench.reap(pty.p.pid, time.monotonic())
    pty.log.close()
    os.close(pty.master)
    return w


def ready(pty):
    if pty.wait_for(bench.READY, 180) is None:
        raise RuntimeError('no prompt')
    pty.wait_for(r'$^', 2.0)


def run_batch(a, argv, env, args):
    p = subprocess.run(argv + ['--'] + args, env=env, cwd=os.path.join(a.work, 'proj'), stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=300)
    return p.returncode, p.stdout.decode('utf-8', 'replace'), p.stderr.decode('utf-8', 'replace')


def scenario(a, name, argv, extra, sc, i):
    tag = '%s-%s-%d' % (name, sc, i)
    home, env = start(a, name, argv, extra, tag, None)
    edit = os.path.join(a.work, 'proj', 'edit.txt')
    with open(edit, 'w') as f:
        f.write('alpha\n')
    if sc == 'version':
        rc, out, err = run_batch(a, argv, env, ['--version'])
        if 'Claude Code' not in out:
            raise RuntimeError('version: %r %r' % (out[-200:], err[-300:]))
        return 'ok ' + out.strip()
    if sc == 'print':
        rc, out, err = run_batch(a, argv, env, ['-p', 'BENCHPING'])
        if 'BENCH_PONG' not in out:
            raise RuntimeError('print: rc %d %r %r' % (rc, out[-200:], err[-300:]))
        return 'ok BENCH_PONG'
    if sc == 'mcplist':
        # not in the default list (so not in the trace): `claude mcp list` runs
        # chunks no traced session runs, so on a split bundle it loads the cold file
        rc, out, err = run_batch(a, argv, env, ['mcp', 'list'])
        if 'No MCP servers' not in out:
            raise RuntimeError('mcp list: rc %d %r %r' % (rc, out[-200:], err[-300:]))
        return 'ok No MCP servers'
    pre = []
    if sc == 'resume':
        pty = interactive(a, argv, env, tag + '-first')
        try:
            ready(pty)
            turn(pty, 'BENCHPING', r'BENCH_PONG')
        finally:
            finish(pty)
        ids = [os.path.basename(p)[:-6] for p in glob.glob(os.path.join(home, '.claude', 'projects', '*', '*.jsonl'))]
        if not ids:
            raise RuntimeError('resume: no session file')
        pre = ['--resume', ids[0]]
        if a.profile:
            env['CLAUDE_HOST_PROFILE'] = os.path.join(a.work, 'prof', tag + '-resumed.json')
    pty = interactive(a, argv, env, tag, pre)
    note = 'ok'
    try:
        ready(pty)
        if sc == 'ping' or sc == 'resume':
            turn(pty, 'BENCHPING', r'BENCH_PONG')
        elif sc == 'bash':
            t = turn(pty, 'BENCHBASH', r'BENCH_TOOL_DONE\s*\d+')
            note += ' bash ' + re.search(r'BENCH_TOOL_DONE\s*(\d+)', t).group(1)
        elif sc == 'edit':
            turn(pty, 'BENCHREAD', r'BENCH_TOOL_DONE')
            turn(pty, 'BENCHEDIT', r'BENCH_TOOL_DONE')
            body = open(edit).read()
            if body != 'BENCH_EDITED\n':
                raise RuntimeError('edit: file is %r' % body)
            note += ' edit.txt=BENCH_EDITED'
        elif sc == 'slash':
            for c in SLASH:
                pty.wait_for(r'$^', 0.5)
                mark = len(pty.buf)
                pty.write(c)
                pty.wait_for(re.escape(c), 10, mark)
                pty.write('\r')
                pty.wait_for(r'$^', 3.0)
                pty.write('\x1b')  # one Esc: a second one at an empty prompt opens Rewind
                pty.wait_for(r'$^', 1.0)
                if pty.p.poll() is not None:
                    raise RuntimeError('died after ' + c)
            turn(pty, 'BENCHPING', r'BENCH_PONG')
            note += ' ' + ' '.join(SLASH) + ', then ping'
        elif sc == 'prompt':
            pty.wait_for(r'$^', 3.0)
    finally:
        _, status, ru = finish(pty)
    return note


def parse_configs(specs):
    out = []
    for s in specs:
        name, rest = s.split('=', 1)
        cli, _, envs = rest.partition(':')
        extra = dict(kv.split('=', 1) for kv in envs.split(',') if kv)
        out.append((name, cli, extra))
    return out


def main():
    ap = argparse.ArgumentParser()
    for k in ('work', 'qjs', 'host-dir'):
        ap.add_argument('--' + k, required=True)
    ap.add_argument('--config', action='append', required=True)
    ap.add_argument('--scenarios', default='version,print,prompt,ping,bash,edit,slash,resume')
    ap.add_argument('--profile', action='store_true')
    ap.add_argument('--runs', type=int, default=1)
    ap.add_argument('--port', type=int, default=18793)
    a = ap.parse_args()
    a.work = os.path.abspath(a.work)
    for d in ('proj', 'emptybin', 'logs', 'homes', 'prof'):
        os.makedirs(os.path.join(a.work, d), exist_ok=True)
    for n in range(7):
        open(os.path.join(a.work, 'proj', 'file%d.txt' % n), 'w').close()
    cfgs = parse_configs(a.config)
    mock = subprocess.Popen(['node', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'mock-api.mjs')],
                            env={'PORT': str(a.port), 'EVENTS': os.path.join(a.work, 'events.jsonl'), 'PATH': os.environ['PATH'],
                                 'EDIT_FILE': os.path.join(os.path.realpath(os.path.join(a.work, 'proj')), 'edit.txt')},
                            stderr=subprocess.PIPE)
    if b'listening' not in mock.stderr.readline():
        sys.exit('mock-api.mjs did not start (port %d in use?)' % a.port)
    results = {}
    failed = 0
    try:
        for i in range(a.runs):
            for sc in a.scenarios.split(','):
                for name, cli, extra in cfgs:
                    try:
                        note = scenario(a, name, [a.qjs, '--host-dir', a.host_dir, '--cli', cli], extra, sc, i)
                    except Exception as e:  # noqa: BLE001
                        note = 'FAIL %s' % e
                        failed += 1
                    results.setdefault(name, {})[sc] = note
                    print('%-12s %-8s %s' % (name, sc, note), flush=True)
    finally:
        os.kill(mock.pid, signal.SIGTERM)
        mock.wait()
    with open(os.path.join(a.work, 'sessions.json'), 'w') as f:
        json.dump(results, f, indent=1)
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
