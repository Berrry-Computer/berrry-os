#!/usr/bin/env python3
"""Claude Code on the Kindle PW5: claude-qjs (QuickJS host, 2.1.337) vs node 24
(2.1.337, and 2.1.302 if pushed), same measures for all, with Berrry's
runner stopped and running. Driven from the Mac over USBNet ssh; the mock
API (mock-api.mjs, fake key) runs on the Mac bound to its USBNet address.
Never the real API; every run gets a fresh HOME under /tmp/ckb in the chroot
(the user's /root/.claude is never read or written).

  hosts/kindle/claude-qjs-kindle.sh bench [--runs 3] [--configs qjs,node337,node302]
      [--berrry stopped,running] [--phases version,p,tui]
  kindle-bench.py --summarize-qemu build/kindle-qemu/qemu.log

Per config and run (device side: hosts/kindle/claude-bench-remote.sh under
claude-measure, which reports wall, CPU and peak RSS = VmHWM of the child):
  version  claude --version
  p        claude -p BENCHPING (one turn against the mock)
  tui      interactive claude under ssh -tt: time to the first output and to
           the prompt (❯), then BENCHPING round trip and a BENCHBASH Bash-tool
           turn; at the prompt and after each turn /proc/<pid>/status
           (VmRSS, RssAnon, RssFile, VmHWM, VmSwap), CPU from /proc/<pid>/stat,
           MemAvailable, and for qjs a CLAUDE_QJS_MEMSTATS snapshot (SIGUSR1).
Berrry: hosts/kindle/control-berrry-os-usbnet.sh stop|start; it is started
again at the end whatever happened. An OOM kill shows as a new "Killed
process" line in dmesg and is recorded.
"""
import argparse, fcntl, json, os, re, select, shlex, signal, statistics, struct, subprocess, sys, termios, time

ANSI = re.compile(rb'\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHMc]')
READY = re.compile(r'❯|for shortcuts')
REMOTE = '/opt/claude-qjs/claude-bench-remote.sh'
MB = 1024.0


class K:
    def __init__(self, a):
        self.a = a
        self.base = ['ssh', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'UserKnownHostsFile=' + (a.known_hosts or '/dev/null'),
                     '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=6',
                     '-o', 'ControlMaster=auto', '-o', 'ControlPath=' + os.path.expanduser('~/.ssh/ckb-%C'),
                     '-o', 'ControlPersist=300']

    def argv(self, cmd, tty=False):
        if self.a.local:  # --local: the same flow on this machine (driver test; no /proc on a Mac)
            return ['sh', '-c', cmd]
        return self.base + (['-tt'] if tty else []) + [self.a.host, cmd]

    def sh(self, cmd, timeout=900, check=False):
        r = subprocess.run(self.argv(cmd), capture_output=True, text=True, timeout=timeout)
        if check and r.returncode:
            raise RuntimeError('remote %r: %s' % (cmd, r.stderr.strip()))
        return r.stdout

    def chroot(self, cmd):
        env = 'CKB_BASE_URL=http://%s:%d' % (self.a.mac_ip, self.a.port)
        if self.a.local:
            m = self.a.mnt
            env += ' CKB_DIR=%s/tmp/ckb CKB_QJS_DIR=%s/opt/claude-qjs CKB_NODE337_DIR=%s/opt/claude-node' % (m, m, m)
            return '/usr/bin/env %s /bin/sh -c %s' % (env, shlex.quote(cmd.replace(REMOTE, m + REMOTE)))
        return 'chroot %s /usr/bin/env %s /bin/sh -c %s' % (self.a.mnt, env, shlex.quote(cmd))


def parse_status(txt):
    o = {}
    for l in txt.splitlines():
        m = re.match(r'(VmRSS|RssAnon|RssFile|RssShmem|VmHWM|VmSwap|VmSize):\s+(\d+) kB', l)
        if m:
            o[m.group(1)] = int(m.group(2)) / MB
    return o


def mem_rows(k, mempath):
    return [json.loads(l) for l in k.sh('cat %s 2>/dev/null' % mempath).splitlines() if l.startswith('{')]


def snapshot(k, pid, qjs, mempath):
    """status + CPU + MemAvailable of pid; for qjs also a memstats line (SIGUSR1)."""
    if qjs:
        want = len(mem_rows(k, mempath)) + 1
        k.sh('kill -USR1 %d' % pid)
    out = k.sh('cat /proc/%d/status; echo @@; cat /proc/%d/stat; echo @@; grep -E "MemAvailable|SwapFree|SwapTotal" /proc/meminfo' % (pid, pid))
    st, stat, mi = (out.split('@@') + ['', ''])[:3]
    s = parse_status(st)
    f = stat.rsplit(')', 1)[-1].split()
    if len(f) > 12:
        s['cpu_ms'] = (int(f[11]) + int(f[12])) * 10
    for l in mi.splitlines():
        m = re.match(r'(\w+):\s+(\d+) kB', l.strip())
        if m:
            s[m.group(1)] = int(m.group(2)) / MB
    if qjs:
        end = time.monotonic() + 60
        while time.monotonic() < end:
            rows = mem_rows(k, mempath)
            if len(rows) >= want:
                r = rows[want - 1]
                s['js_heap'] = r.get('malloc_size', 0) / 1048576
                s['qbc_mapped'] = r.get('qbc_mapped', 0) / 1048576
                break
            time.sleep(1)
    return s


class Pty:
    def __init__(self, cmd, log):
        self.master, slave = os.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
        self.p = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        self.buf = b''
        self.first = None
        self.log = open(log, 'wb', buffering=0)

    def pump(self, timeout):
        r, _, _ = select.select([self.master], [], [], timeout)
        if r:
            try:
                d = os.read(self.master, 65536)
            except OSError:
                d = b''
            if d and self.first is None and d.strip():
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
            if not self.pump(0.05):
                return None
        return None

    def write(self, s):
        try:
            os.write(self.master, s.encode())
        except OSError:  # the ssh side went away (device dropped off USBNet)
            pass


def blocks(text):
    """the '== TAG rc=N ... == end TAG' blocks claude-bench-remote.sh prints"""
    out = {}
    for m in re.finditer(r'== (\S+) rc=(\d+)\n(.*?)== end \1', text, re.S):
        tag, rc, body = m.group(1), int(m.group(2)), m.group(3)
        r = {'rc': rc, 'out': body.split('-- err')[0].replace('-- out\n', '', 1)}
        mm = re.search(r'-- measure\n(\{.*\})', body)
        if mm:
            r.update(json.loads(mm.group(1)))
        r['mem'] = [json.loads(l) for l in body.split('-- mem\n', 1)[-1].splitlines() if l.startswith('{')] if '-- mem\n' in body else []
        out[tag] = r
    return out


def flat_short(r):
    o = {'ok': r.get('ok'), 'wall_ms': r.get('wall_ms'), 'cpu_ms': (r.get('user_ms') or 0) + (r.get('sys_ms') or 0),
         'peak_rss_mb': (r.get('maxrss_kb') or 0) / MB}
    top = [x for x in r.get('mem', []) if x.get('label') == 'top_level_done']
    if top:
        o['top_heap_mb'] = top[0]['malloc_size'] / 1048576
        o['top_anon_mb'] = top[0].get('rss_anon', -1) / 1048576
        o['top_file_mb'] = top[0].get('rss_file', -1) / 1048576
    return o


def run_short(k, mode, cfg, tag, prompt=''):
    cmd = 'sh %s %s %s %s %s' % (REMOTE, mode, cfg, tag, shlex.quote(prompt) if prompt else '')
    txt = k.sh(k.chroot(cmd), timeout=1200)
    b = blocks(txt).get(tag)
    if not b:
        return {'ok': False, 'raw': txt[-800:]}
    want = {'version': 'Claude Code', 'p': 'BENCH_PONG' if 'PING' in prompt else 'BENCH_TOOL_DONE', 'mcp': 'MCP'}[mode]
    b['ok'] = b['rc'] == 0 and want.lower() in b['out'].lower()
    r = flat_short(b)
    if not b['ok']:
        r['tail'] = txt[-600:]
    return r


def run_tui(k, cfg, tag, logdir):
    a = k.a
    qjs = cfg == 'qjs'
    d = '%s/tmp/ckb/out' % a.mnt
    mempath = '%s/%s.mem.jsonl' % (d, tag)
    cmd = k.argv(k.chroot('sh %s tui %s %s' % (REMOTE, cfg, tag)), tty=True)
    t0 = time.monotonic()
    pty = Pty(cmd, os.path.join(logdir, tag + '.log'))
    res = {'ok': False}
    try:
        t = pty.wait_for(READY, a.tui_timeout)
        if t is None:
            raise RuntimeError('no prompt')
        res['first_output_ms'] = ((pty.first or t) - t0) * 1000 - a.ssh_ms
        res['tui_ms'] = (t - t0) * 1000 - a.ssh_ms
        pid = int(k.sh('cat %s/%s.pid' % (d, tag)).strip())
        res['prompt'] = snapshot(k, pid, False, None)  # CPU and HWM right at the prompt
        pty.wait_for(r'$^', 3.0)
        res['prompt_settled'] = snapshot(k, pid, qjs, mempath)
        for word, done, key in (('BENCHPING', r'BENCH_PONG', 'ping'), ('BENCHBASH', r'BENCH_TOOL_DONE', 'bash')):
            mark = len(pty.buf)
            pty.write(word)
            pty.wait_for(word, 30, mark)
            mark = len(pty.buf)
            c0 = snapshot(k, pid, False, None).get('cpu_ms')
            t1 = time.monotonic()
            pty.write('\r')
            t = pty.wait_for(done, a.turn_timeout, mark)
            if t is None:
                raise RuntimeError('no ' + done)
            res[key + '_ms'] = (t - t1) * 1000
            pty.wait_for(r'$^', 1.0)
            s = snapshot(k, pid, qjs, mempath)
            res[key + '_cpu_ms'] = s.get('cpu_ms', 0) - (c0 or 0)
            res[key] = s
            if key == 'bash':
                m = re.search(r'BENCH_TOOL_DONE\s*(\S+)', pty.text(mark))
                res['bash_out'] = m.group(1) if m else None
        res['ok'] = True
    except (RuntimeError, ValueError, subprocess.TimeoutExpired) as e:
        res['error'] = str(e)
        print('  %s: %s (log %s)' % (tag, e, pty.log.name), file=sys.stderr, flush=True)
    for _ in range(2):
        pty.write('\x03')
        pty.wait_for(r'$^', 0.5)
    end = time.monotonic() + 60
    while pty.p.poll() is None and time.monotonic() < end:
        pty.pump(0.1)
    if pty.p.poll() is None:
        k.sh('kill -9 $(cat %s/%s.pid) 2>/dev/null' % (d, tag))
        pty.p.kill()
    pty.log.close()
    os.close(pty.master)
    time.sleep(1)
    m = k.sh('cat %s/%s.json 2>/dev/null' % (d, tag)).strip()
    if m.startswith('{'):
        res['measure'] = json.loads(m)
        res['session_peak_mb'] = res['measure']['maxrss_kb'] / MB
        res['session_cpu_ms'] = res['measure']['user_ms'] + res['measure']['sys_ms']
    return res


def flat_tui(r):
    o = {k: r.get(k) for k in ('ok', 'first_output_ms', 'tui_ms', 'ping_ms', 'ping_cpu_ms', 'bash_ms', 'bash_cpu_ms',
                               'session_peak_mb', 'session_cpu_ms')}
    for ph in ('prompt', 'prompt_settled', 'ping', 'bash'):
        s = r.get(ph) or {}
        for k2 in ('cpu_ms', 'VmHWM', 'VmRSS', 'RssAnon', 'RssFile', 'VmSwap', 'MemAvailable', 'js_heap'):
            if k2 in s:
                o['%s.%s' % (ph, k2)] = s[k2]
    return o


def berrry(a, act):
    if a.local:
        return 0
    r = subprocess.run(['sh', os.path.join(a.root, 'hosts/kindle/control-berrry-os-usbnet.sh'), act],
                       capture_output=True, text=True, timeout=180)
    return r.returncode


def berrry_pids(k):
    return k.sh("ps | awk '/berrry-js-runn/ && !/awk/ {print $1}'").split()


def oom_lines(k):
    return [l for l in k.sh('dmesg 2>/dev/null | grep -iE "killed process|out of memory"').splitlines() if l.strip()]


def med(rows, key):
    v = [r[key] for r in rows if r.get('ok') and isinstance(r.get(key), (int, float))]
    return statistics.median(v) if v else None


def table(results, cfgs, out):
    lines = []
    for state, per in results.items():
        lines.append('Berrry %s: median of the ok runs (ms; MiB)' % state)
        lines.append('  %-30s' % 'config' + ''.join(' %12s' % c for c in cfgs))
        for ph in ('version', 'p', 'tui'):
            keys = []
            for c in cfgs:
                for r in per.get(c, {}).get(ph, []):
                    keys += [k2 for k2, v in r.items() if k2 not in keys and k2 != 'ok' and isinstance(v, (int, float))]
            for k2 in keys:
                row = '  %-30s' % (ph + ' ' + k2)
                for c in cfgs:
                    m = med(per.get(c, {}).get(ph, []), k2)
                    row += ' %12s' % ('-' if m is None else '%.0f' % m if abs(m) >= 10 else '%.1f' % m)
                lines.append(row)
        lines.append('  %-30s' % 'ok runs version/p/tui' + ''.join(
            ' %12s' % '/'.join(str(sum(1 for r in per.get(c, {}).get(ph, []) if r.get('ok'))) for ph in ('version', 'p', 'tui'))
            for c in cfgs))
        lines.append('')
    txt = '\n'.join(lines)
    print(txt)
    with open(os.path.join(out, 'summary.txt'), 'w') as f:
        f.write(txt + '\n')


def summarize_qemu(path):
    txt = open(path, errors='replace').read()
    m = re.search(r'== uname (.*)', txt)
    print('qemu: %s' % (m.group(1).strip() if m else '?'))
    for l in re.findall(r'(Mem(?:Total|Available):.*)', txt)[:2]:
        print('  ' + l.strip())
    rows = blocks(txt)
    for tag, b in rows.items():
        want = 'claude code' if tag.startswith('version') else 'bench_pong' if tag.startswith('ping') else \
            'bench_tool_done' if tag.startswith('bash') else 'mcp'
        b['ok'] = b['rc'] == 0 and want in b['out'].lower()
        f = flat_short(b)
        ex = [x for x in b['mem'] if x.get('label') == 'exit']
        if ex:
            f['exit_heap_mb'] = ex[-1]['malloc_size'] / 1048576
            f['exit_anon_mb'] = ex[-1].get('rss_anon', -1) / 1048576
        print('  %-10s ok=%-5s wall %6.0f ms  cpu %6.0f ms  peak RSS %5.1f MiB  heap/anon@top %5.1f/%5.1f  heap/anon@exit %5.1f/%5.1f  | %s' % (
            tag, f['ok'], f['wall_ms'] or 0, f['cpu_ms'], f['peak_rss_mb'], f.get('top_heap_mb', -1), f.get('top_anon_mb', -1),
            f.get('exit_heap_mb', -1), f.get('exit_anon_mb', -1), ' '.join(b['out'].split())[:50]))
    if 'qemu done' not in txt:
        print('qemu run did not finish (see %s)' % path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--summarize-qemu')
    ap.add_argument('--root')
    ap.add_argument('--host')
    ap.add_argument('--mnt', default='/var/tmp/berrry-alpine-root')
    ap.add_argument('--mac-ip', default='192.168.15.201')
    ap.add_argument('--known-hosts')
    ap.add_argument('--port', type=int, default=18793)
    ap.add_argument('--runs', type=int, default=3)
    ap.add_argument('--configs', default='qjs,node337,node302')
    ap.add_argument('--berrry', default='stopped,running')
    ap.add_argument('--phases', default='version,p,tui')
    ap.add_argument('--tui-timeout', type=float, default=600)
    ap.add_argument('--turn-timeout', type=float, default=600)
    ap.add_argument('--out')
    ap.add_argument('--local', action='store_true', help='--mnt is a local fake root (driver test on the Mac)')
    a = ap.parse_args()
    if a.summarize_qemu:
        return summarize_qemu(a.summarize_qemu)
    k = K(a)
    cfgs = a.configs.split(',')
    have = k.sh('for d in /opt/claude-qjs/claude-qjs /opt/claude-node/launch.cjs /opt/claude-node-2.1.302/launch.cjs; '
                'do [ -e %s$d ] && echo $d; done' % a.mnt).split()
    need = {'qjs': '/opt/claude-qjs/claude-qjs', 'node337': '/opt/claude-node/launch.cjs', 'node302': '/opt/claude-node-2.1.302/launch.cjs'}
    skipped = [c for c in cfgs if need[c] not in have]
    cfgs = [c for c in cfgs if c not in skipped]
    if skipped:
        print('not installed, skipped: %s' % ','.join(skipped), flush=True)
    out = a.out or os.path.join(a.root, 'build/claude-qjs-kindle/bench-' + time.strftime('%Y%m%d-%H%M%S'))
    logdir = os.path.join(out, 'logs')
    os.makedirs(logdir, exist_ok=True)
    t = time.monotonic()
    k.sh('true')
    a.ssh_ms = (time.monotonic() - t) * 1000
    t = time.monotonic()
    k.sh('true')
    a.ssh_ms = min(a.ssh_ms, (time.monotonic() - t) * 1000)
    info = {'ssh_ms': a.ssh_ms, 'uname': k.sh('uname -a').strip(), 'meminfo': k.sh('head -5 /proc/meminfo'),
            'node': k.sh(k.chroot('node --version')).strip(), 'oom_before': len(oom_lines(k))}
    print('ssh round trip %.0f ms; %s; node %s' % (a.ssh_ms, info['uname'], info['node']), flush=True)
    mock = subprocess.Popen(['node', os.path.join(a.root, 'tools/claude-bench/mock-api.mjs')],
                            env={'PORT': str(a.port), 'BIND': a.mac_ip, 'EVENTS': os.path.join(out, 'events.jsonl'),
                                 'PATH': os.environ['PATH']}, stderr=subprocess.PIPE)
    mock.stderr.readline()
    results = {}
    try:
        for state in a.berrry.split(','):
            berrry(a, 'stop' if state == 'stopped' else 'start')
            time.sleep(20 if state == 'running' else 3)
            info['berrry_%s_pids' % state] = berrry_pids(k)
            if state == 'running' and info['berrry_running_pids']:
                info['berrry_rss'] = parse_status(k.sh('cat /proc/%s/status' % info['berrry_running_pids'][0]))
            info['mem_%s' % state] = k.sh('grep -E "MemFree|MemAvailable|SwapFree" /proc/meminfo')
            print('Berrry %s: pids %s; %s' % (state, info['berrry_%s_pids' % state], ' '.join(info['mem_%s' % state].split())), flush=True)
            per = results.setdefault(state, {})
            for i in range(a.runs):
                for c in cfgs:
                    r = per.setdefault(c, {})
                    if state == 'running' and not berrry_pids(k):
                        print('  Berrry runner gone: starting it again', flush=True)
                        info.setdefault('berrry_restarts', []).append('%s run %d before %s' % (state, i, c))
                        berrry(a, 'start')
                        time.sleep(20)
                    oom0 = len(oom_lines(k))
                    tag = '%s-%s-%d' % (c, state, i)
                    if 'version' in a.phases:
                        x = run_short(k, 'version', c, tag + '-v')
                        r.setdefault('version', []).append(x)
                        print('version %s %s' % (tag, json.dumps(x)), flush=True)
                    if 'p' in a.phases:
                        x = run_short(k, 'p', c, tag + '-p', 'BENCHPING')
                        r.setdefault('p', []).append(x)
                        print('p       %s %s' % (tag, json.dumps(x)), flush=True)
                    if 'tui' in a.phases:
                        x = run_tui(k, c, tag + '-tui', logdir)
                        r.setdefault('tui_raw', []).append(x)
                        r.setdefault('tui', []).append(flat_tui(x))
                        print('tui     %s %s' % (tag, json.dumps(flat_tui(x))), flush=True)
                    new = oom_lines(k)[oom0:]
                    if new:
                        print('  OOM: %s' % new, flush=True)
                        info.setdefault('oom', []).append({'tag': tag, 'lines': new})
    finally:
        mock.terminate()
        print('starting Berrry again: rc=%d' % berrry(a, 'start'), flush=True)
        info['oom_after'] = len(oom_lines(k))
        with open(os.path.join(out, 'results.json'), 'w') as f:
            json.dump({'info': info, 'results': results, 'args': vars(a)}, f, indent=1)
    table({s: {c: {ph: v for ph, v in d.items() if ph != 'tui_raw'} for c, d in per.items()} for s, per in results.items()}, cfgs, out)
    print('results: %s' % out)


if __name__ == '__main__':
    main()
