// _proc.js -- run one headless command as the app, with a timeout and at most
// one run per key in flight. For a widget that needs a CLI's answer (e.g.
// `agy usage --json` in app.tokens) without opening a terminal tab.
//
//   if (proc.available(env)) proc.run(env, 'agy-usage', {
//     argv: [bin, 'usage', '--json'], out: absPath, timeoutSec: 45,
//     vars: { HOME: VIBE_HOME }, path: binDir
//   }, function(err, rc) { ... });
//
// stdout goes to `out` only when the command exits 0 with output (written to a
// temp file, then renamed, so a reader never sees half a file); stderr goes to
// `out + '.err'` on failure. The callback runs on the JS thread once the
// command ends (rc 137 = killed by the timeout) and the engine repaints after
// it. Android only (ProcessBuilder through env.jni): elsewhere available() is
// false and run() returns false. The wait happens on a JNI worker thread, so a
// run occupies one worker until it exits or the watchdog kills it.

var _inflight = Object.create(null);   // key -> started-at ms

function available(env) {
  return !!(env && env.jni && env.jni.newArray && env.jni.setElement &&
    env.jni.findClass && env.jni.newObject && env.jni.call && env.jni.release) &&
    (typeof hostSupports !== 'function' || hostSupports(env, 'androidJni'));
}

function busy(key) { return !!_inflight[key]; }

function shQuote(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "'\\''") + "'";
}

function script(opts) {
  var t = Math.max(1, Math.floor(opts.timeoutSec || 30));
  var lines = ['exec </dev/null >/dev/null 2>&1'];
  if (opts.path) lines.push('export PATH=' + shQuote(opts.path + ':/system/bin'));
  var vars = opts.vars || {};
  for (var k in vars) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) lines.push('export ' + k + '=' + shQuote(vars[k]));
  }
  lines.push(
    'OUT=' + shQuote(opts.out),
    'TMP="$OUT.tmp.$$"',
    opts.argv.map(shQuote).join(' ') + ' >"$TMP" 2>"$OUT.err" & P=$!',
    '( sleep ' + t + '; kill -9 $P ) & W=$!',
    'wait $P; RC=$?',
    'kill $W 2>/dev/null',
    'if [ "$RC" -eq 0 ] && [ -s "$TMP" ]; then mv -f "$TMP" "$OUT"; rm -f "$OUT.err"; else rm -f "$TMP"; fi',
    'exit $RC');
  return lines.join('\n');
}

// opts: { argv: [bin, ...args], out: absolute path, timeoutSec, vars: {NAME: value},
//         path: dir prepended to /system/bin, shell: absolute path (default /system/bin/sh) }
// Returns true when started; false when unavailable or `key` is still running.
function run(env, key, opts, cb) {
  if (!available(env) || !opts || !opts.argv || !opts.argv.length || !opts.out) return false;
  var limitMs = (Math.max(1, opts.timeoutSec || 30) + 15) * 1000;
  var now = Date.now();
  // A run whose callback never comes back frees its slot after the timeout.
  if (_inflight[key] && now - _inflight[key] < limitMs) return false;
  _inflight[key] = now;
  var done = false;
  function finish(err, rc) {
    if (done) return;
    done = true;
    delete _inflight[key];
    if (cb) { try { cb(err, rc); } catch (e) { if (env.log) env.log('proc ' + key + ': ' + e); } }
  }
  var argv = [opts.shell || '/system/bin/sh', '-c', script(opts)];
  var jni = env.jni;
  try {
    jni.newArray('java/lang/String', argv.length, function(e0, arr) {
      if (e0 || arr == null || arr < 0) return finish('JNI array failed');
      var i = 0;
      (function setNext() {
        if (i === argv.length) return startPb(arr);
        jni.setElement(arr, i, argv[i], function(e) {
          if (e) { jni.release(arr); return finish('JNI argv failed'); }
          i++;
          setNext();
        });
      })();
    });
  } catch (e) {
    finish('JNI error: ' + e);
    return false;
  }
  function startPb(arr) {
    jni.findClass('java/lang/ProcessBuilder', function(e1, cls) {
      if (e1 || cls == null || cls < 0) { jni.release(arr); return finish('ProcessBuilder unavailable'); }
      jni.newObject(cls, '([Ljava/lang/String;)V', [arr], function(e2, pb) {
        jni.release(cls);
        jni.release(arr);
        if (e2 || pb == null || pb < 0) return finish('ProcessBuilder init failed');
        jni.call(pb, 'start', '()Ljava/lang/Process;', [], function(e3, p) {
          jni.release(pb);
          if (e3 || p == null || p < 0) return finish('Process start failed');
          // Blocks a JNI worker until the shell exits; its watchdog bounds that.
          jni.call(p, 'waitFor', '()I', [], function(e4, rc) {
            jni.release(p);
            if (e4) return finish('Process wait failed');
            finish(null, typeof rc === 'number' ? rc : Number(rc));
          });
        });
      });
    });
  }
  return true;
}

module.exports = { available: available, busy: busy, run: run, shQuote: shQuote };
