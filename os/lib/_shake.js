// _shake.js -- accelerometer shake detection (architecture layer 4).
//
//   var Shake = require('_shake');
//   Shake.available(env)          an accelerometer backend exists on this host
//   var s = Shake.start(env, cb)  cb() once per shake; null when unavailable
//   Shake.stop(env, s)            unregister the listener
//   Shake.sourceDir(env, spec)    widget directory for a spec, or null
//
// Backends:
//   env.motion  the host's native detector (Android: shake_android.c, an NDK
//            sensor queue doing the spike math in C). JS hears one __bus
//            "shake" per shake and nothing per sample.
//   Android, older .so  SensorManager + a SensorEventListener built by
//            env.jni.createProxy.
//            Android reuses one SensorEvent (and its values float[]) per sensor
//            queue, so the array handle is fetched once, pinned, and each
//            event costs one Arrays.toString round trip.
//   iOS, Kindle  none: available() is false.
//
// Proxy callbacks run with no particular widget active: never call
// env.timer/env.timeout from cb (docs/shake-to-edit.md). Every sensor
// callback returns false: a sample is not a screen change, and a pumped JNI
// callback repaints the foreground app unless it says so (~16 Hz, twice per
// sample, was a full render ~30 times a second on an idle home screen).

var SENSOR_ACCELEROMETER = 1;
var SENSOR_DELAY_UI = 2;      // ~16 Hz
var GRAVITY = 9.81;
var SPIKE_G = 3.0;            // |a| / g: require a firmer, deliberate shake
var SPIKES = 5;               // above-threshold readings in WINDOW_MS
var WINDOW_MS = 800;
var COOLDOWN_MS = 3000;
var createDetector = require('./_shake_detector.js');

function available(env) { return !!(env.motion && env.motion.shake) || hasJni(env); }

// The native detector: same thresholds, no per-sample JS. null when the host
// has none or reports no sensor (the JNI listener is tried then).
function startNative(env, cb) {
  if (!(env.motion && env.motion.shake)) return null;
  var s = { native: true, stopped: false, fn: null };
  s.fn = function(data) {
    if (s.stopped) return false;
    env.log('shake: ' + (data && data.g ? data.g + 'g' : 'detected'));
    try { cb(); } catch (e) { env.log('shake: cb threw ' + e); }
    return false;
  };
  if (!env.motion.shake({ g: SPIKE_G, count: SPIKES, windowMs: WINDOW_MS, cooldownMs: COOLDOWN_MS })) {
    env.log('shake: no native accelerometer');
    return null;
  }
  __bus.on('shake', s.fn);
  env.log('shake: native detector on');
  return s;
}

// Pinned handle ids live in cacheShared so they outlive a hot reload: the
// release callback queued by stop() dies with the old JS context, and every
// reload used to leak a listener + SensorManager + Sensor + values array until
// the JNI handle table filled ("createProxy failed").
//   LIVE   the running listener's handles
//   DYING  {sm, listener} pairs whose unregister is queued; the callback
//          drops its entry, so whatever start() still finds there belongs
//          to a context that died before the callback ran
var LIVE = '_shakeLive', DYING = '_shakeDying';
function keep(env, s) {
  if (!env.cacheShared) return;
  env.cacheShared(LIVE, s ? { sm: s.sm, sensor: s.sensor, listener: s.listener, values: s.values } : null);
}

// sm + listener are released in the callback of the call that uses them
// (never right after queuing it); sensor and values are not in that call.
function reap(env, h) {
  if (!h) return;
  if (h.sensor) env.jni.release(h.sensor);
  if (h.values) env.jni.release(h.values);
  if (!(h.sm && h.listener > 0)) {
    if (h.listener > 0) env.jni.release(h.listener);
    if (h.sm) env.jni.release(h.sm);
    return;
  }
  var pair = { sm: h.sm, listener: h.listener };
  var dying = (env.cacheShared && env.cacheShared(DYING)) || [];
  dying.push(pair);
  if (env.cacheShared) env.cacheShared(DYING, dying);
  env.jni.call(h.sm, 'unregisterListener', '(Landroid/hardware/SensorEventListener;)V',
    [h.listener], function() {
      env.jni.release(h.listener);
      env.jni.release(h.sm);
      if (!env.cacheShared) return;
      var d = env.cacheShared(DYING) || [];
      env.cacheShared(DYING, d.filter(function(e) { return e.listener !== pair.listener; }));
    });
}

// What earlier contexts left: the live set and unfinished unregisters.
function reapLeftovers(env) {
  if (!env.cacheShared) return;
  var live = env.cacheShared(LIVE), dying = env.cacheShared(DYING) || [];
  env.cacheShared(LIVE, null);
  env.cacheShared(DYING, null);
  for (var i = 0; i < dying.length; i++) reap(env, dying[i]);
  reap(env, live);
}

function start(env, cb) {
  if (!available(env)) return null;
  // A JNI listener an older context left (e.g. before a .so with env.motion).
  if (hasJni(env)) reapLeftovers(env);
  // The installed native detector counts samples, not direction changes.
  // Use the direction-aware JNI path until the host supports that detector.
  if (!hasJni(env)) return startNative(env, cb);
  if (env.motion && env.motion.shake) env.motion.shake(null);
  var s = { sm: 0, sensor: 0, listener: 0, values: 0, busy: false,
            stopped: false };
  var detect = createDetector();

  function onValues(str) {
    var m = String(str || '').match(/-?[\d.]+(?:E-?\d+)?/g);
    if (!m || m.length < 3) return;
    var x = +m[0], y = +m[1], z = +m[2];
    var g = Math.sqrt(x * x + y * y + z * z) / GRAVITY;
    if (!s.seen) { s.seen = true; env.log('shake: first reading ' + g.toFixed(2) + 'g'); }
    if (detect(x, y, z, Date.now())) {
      try { cb(); } catch (e) { env.log('shake: cb threw ' + e); }
    }
  }

  function readValues() {
    s.busy = true;
    env.jni.callStatic('java/util/Arrays', 'toString', '([F)Ljava/lang/String;',
      [s.values], function(err, str) {
        s.busy = false;
        if (!err && !s.stopped) onValues(str);
        return false;
      });
  }

  function onEvent(method, args) {
    var ev = args && args[0];
    if (method !== 'onSensorChanged' || s.stopped || s.busy) {
      if (ev) env.jni.release(ev);
      return false;
    }
    if (s.values) { env.jni.release(ev); readValues(); return false; }
    s.busy = true;
    env.jni.getField(ev, 'values', '[F', function(err, arr) {
      env.jni.release(ev);
      s.busy = false;
      if (err || !arr || s.stopped) return false;
      s.values = env.jni.pin(arr);
      keep(env, s);
      readValues();
      return false;
    });
    return false;
  }

  s.listener = env.jni.createProxy('android/hardware/SensorEventListener', onEvent);
  if (!(s.listener > 0)) { env.log('shake: createProxy failed'); return null; }
  keep(env, s);

  env.jni.call(env.jni.getActivity(), 'getSystemService',
    '(Ljava/lang/String;)Ljava/lang/Object;', ['sensor'], function(err, sm) {
      if (err || !sm || s.stopped) { env.log('shake: no SensorManager ' + err); return; }
      s.sm = env.jni.pin(sm);
      keep(env, s);
      env.jni.call(s.sm, 'getDefaultSensor', '(I)Landroid/hardware/Sensor;',
        [SENSOR_ACCELEROMETER], function(e2, sensor) {
          if (e2 || !sensor || s.stopped) { env.log('shake: no accelerometer ' + e2); return; }
          s.sensor = env.jni.pin(sensor);
          keep(env, s);
          env.jni.call(s.sm, 'registerListener',
            '(Landroid/hardware/SensorEventListener;Landroid/hardware/Sensor;I)Z',
            [s.listener, s.sensor, SENSOR_DELAY_UI], function(e3, ok) {
              env.log('shake: listener ' + (ok ? 'registered' : 'refused ' + e3));
            });
        });
    });
  return s;
}

function stop(env, s) {
  if (!s || s.stopped) return;
  s.stopped = true;
  if (s.native) {
    __bus.off('shake', s.fn);
    env.motion.shake(null);
    return;
  }
  keep(env, null);
  reap(env, s);
}

// ---- spec -> source directory ---------------------------------------------
// Directory names drop the params and features, use '_' for multi-word names,
// and apps/ + dev/ get the 'app.' prefix; widgets/ + controls/ use their
// category (CLAUDE.md, "Widget file layout").

function specKey(spec) {
  var k = String(spec || '').replace(/[+(].*$/, '');
  var dot = k.indexOf('.');
  if (dot < 0) return k;
  return k.slice(0, dot) + '.' + k.slice(dot + 1).replace(/\./g, '_');
}

function dirKey(prefix, name) {
  return prefix + '.' + name.replace(/(\+|__).*$/, '');
}

function walk(env, abs, depth, fn) {
  var ents = env.fs.readDirStat(abs);
  if (!ents) return;
  for (var i = 0; i < ents.length; i++) {
    var e = ents[i];
    if (!e.isDir || e.name.charAt(0) === '.') continue;
    var p = abs + '/' + e.name;
    if (e.name.indexOf('@') > 0) fn(e.name, p);
    else if (depth > 0) walk(env, p, depth - 1, fn);
  }
}

var _dirs = null;
function sourceDir(env, spec) {
  var root = VIBE_CODE;
  if (!_dirs) {
    _dirs = {};
    ['apps', 'dev'].forEach(function(top) {
      walk(env, root + '/' + top, 3, function(name, p) {
        var k = dirKey('app', name);
        if (!_dirs[k]) _dirs[k] = p;
      });
    });
    ['widgets', 'controls'].forEach(function(top) {
      var cats = env.fs.readDir(root + '/' + top) || [];
      cats.forEach(function(cat) {
        walk(env, root + '/' + top + '/' + cat, 0, function(name, p) {
          var k = dirKey(cat, name);
          if (!_dirs[k]) _dirs[k] = p;
        });
      });
    });
  }
  return _dirs[specKey(spec)] || null;
}

module.exports = {
  available: available,
  start: start,
  stop: stop,
  sourceDir: sourceDir,
  specKey: specKey
};
