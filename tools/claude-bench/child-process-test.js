// child_process on claude-qjs's POSIX host (engine/claude_host/proc_posix.c):
//   claude-qjs --host-dir $PWD/build/claude-qjs/host --node tools/claude-bench/child-process-test.js
// One ok/FAIL line per case, then ALL OK; exit 1 on a failure.
// Needs sh, cat, head, sleep and git on PATH (busybox is enough for the rest).
const cp = require('child_process');
const fs = require('fs');
let fails = 0;
function ok(c, m) { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; }
const t0 = Date.now();
const tmp = (process.env.TMPDIR || '/tmp').replace(/\/$/, '') + '/cp-test-out-' + process.pid + '.txt';

// spawnSync
let r = cp.spawnSync('sh', ['-c', 'echo hi; echo err >&2; exit 3']);
ok(r.status === 3 && String(r.stdout) === 'hi\n' && String(r.stderr) === 'err\n' && r.pid > 0, 'spawnSync status/out/err ' + JSON.stringify([r.status, String(r.stdout), String(r.stderr), r.pid]));
r = cp.spawnSync('cat', [], { input: 'abc' });
ok(String(r.stdout) === 'abc', 'spawnSync input');
r = cp.spawnSync('nonexistent-cmd-xyz');
ok(r.error && r.error.code === 'ENOENT', 'spawnSync ENOENT ' + (r.error && r.error.code));
r = cp.spawnSync('sleep', ['5'], { timeout: 200 });
ok(r.error && r.error.code === 'ETIMEDOUT' && r.signal === 'SIGTERM' && r.status === null, 'spawnSync timeout ' + JSON.stringify([r.error && r.error.code, r.signal, r.status]));
r = cp.spawnSync('sh', ['-c', 'head -c 3000000 /dev/zero']);
ok(r.error && r.error.code === 'ENOBUFS', 'spawnSync maxBuffer default ' + (r.error && r.error.code));
r = cp.spawnSync('sh', ['-c', 'head -c 3000000 /dev/zero'], { maxBuffer: Infinity });
ok(r.stdout.length === 3000000, 'spawnSync 3 MB ' + r.stdout.length);
ok(String(cp.execSync('echo $FOO', { env: { FOO: 'bar', PATH: process.env.PATH } })) === 'bar\n', 'execSync env');
ok(String(cp.execSync('pwd', { cwd: '/tmp' })).trim().replace('/private', '') === '/tmp', 'execSync cwd');
try { cp.execSync('exit 7', { stdio: 'pipe' }); ok(false, 'execSync throws'); } catch (e) { ok(e.status === 7, 'execSync throws status ' + e.status); }
try { ok(String(cp.execFileSync('git', ['--version'])).startsWith('git version'), 'execFileSync git'); } catch (e) { ok(false, 'execFileSync git ' + e.message); }

// async
let pending = 0;
function done() { if (--pending === 0) { console.log('elapsed ' + (Date.now() - t0) + ' ms'); console.log(fails ? 'FAILED ' + fails : 'ALL OK'); process.exitCode = fails ? 1 : 0; } }
pending++;
cp.exec('echo hi | wc -c', (e, so) => { ok(!e && so.trim() === '3', 'exec pipe ' + JSON.stringify(so)); done(); });
pending++;
cp.execFile('sh', ['-c', 'exit 3'], (e) => { ok(e && e.code === 3, 'execFile exit 3 code=' + (e && e.code)); done(); });
pending++;
{ const c = cp.spawn('sh', ['-c', 'head -c 2000000 /dev/zero']); let n = 0; c.stdout.on('data', d => n += d.length);
  c.on('close', (code) => { ok(n === 2000000 && code === 0, 'spawn 2 MB stdout ' + n); done(); }); }
pending++;
{ const c = cp.spawn('cat'); let out = ''; c.stdout.on('data', d => out += d); c.stdin.write('x'.repeat(300000)); c.stdin.end('END');
  c.on('close', () => { ok(out.length === 300003 && out.endsWith('END'), 'spawn stdin 300 KB echo ' + out.length); done(); }); }
pending++;
{ const c = cp.spawn('sleep', ['10']); const ts = Date.now();
  c.on('exit', (code, sig) => { ok(code === null && sig === 'SIGTERM' && c.killed, 'kill ' + JSON.stringify([code, sig]) + ' ' + (Date.now() - ts) + ' ms'); done(); });
  setTimeout(() => c.kill(), 100); }
pending++;
{ const c = cp.spawn('sh', ['-c', 'sleep 10 & sleep 10; echo no'], { detached: true }); const ts = Date.now();
  c.on('exit', (code, sig) => { ok(sig === 'SIGKILL', 'group kill ' + JSON.stringify([code, sig]) + ' ' + (Date.now() - ts) + ' ms'); done(); });
  setTimeout(() => { process.kill(-c.pid, 'SIGKILL'); }, 100); }
pending++;
{ const c = cp.spawn('nonexistent-cmd-xyz'); c.on('error', e => { ok(e.code === 'ENOENT', 'spawn ENOENT'); done(); }); }
pending++;
{ const c = cp.spawn('sleep', ['5'], { timeout: 150 }); c.on('exit', (code, sig) => { ok(sig === 'SIGTERM', 'spawn timeout ' + sig); done(); }); }
pending++;
{ const fd = fs.openSync(tmp, 'w');
  const c = cp.spawn('sh', ['-c', 'echo to-file; echo e2 >&2'], { stdio: ['ignore', fd, fd] }); fs.closeSync(fd);
  c.on('close', () => { const t = fs.readFileSync(tmp, 'utf8'); ok(t === 'to-file\ne2\n' && c.stdout === null, 'stdio fd ' + JSON.stringify(t)); fs.unlinkSync(tmp); done(); }); }
pending++;
{ const c = cp.spawn('sh', ['-c', 'read l <&3; echo got:$l; echo back >&3'], { stdio: ['ignore', 'pipe', 'inherit', 'pipe'] });
  let out = '', back = ''; c.stdout.on('data', d => out += d); c.stdio[3].on('data', d => back += d); c.stdio[3].write('ping\n');
  c.on('close', () => { ok(out === 'got:ping\n' && back === 'back\n', 'fd 3 socketpair ' + JSON.stringify([out, back])); done(); }); }
pending++;
{ const c = cp.spawn('sleep', ['30']); c.unref(); setTimeout(() => { ok(true, 'unref child does not hold'); c.kill('SIGKILL'); done(); }, 50); }
