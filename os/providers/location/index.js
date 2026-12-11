// Location provider — native env.location when available, Android env.jni otherwise.
// Android requires ACCESS_COARSE_LOCATION or ACCESS_FINE_LOCATION in manifest.
// Native hosts report their own source names; iOS uses corelocation and keeps
// the system's approximate/full accuracy choice in the returned acc field.
//
// Methods:
//   get(env, {src})        → Promise<{lat, lng, acc, time, age, src, provider}>
//                            src: 'gps' | 'network' | 'passive' | 'fused' (default: try gps→network)
//   watch(env, onFix)      → {stop()} | null: a listener kept on until stop()
//   providers(env)         → Promise<[provider names]>
//   available(env)         → bool: this host has a location backend
//   permission(env)        → Promise<bool>: Android location grant held
//   askPermission(env)     → Promise: show the system grant dialog
//
// Returns null in .data and an error string when no fix is available.

var DEFAULT_TRY = ['gps', 'network', 'passive'];

function call(env, handle, method, sig, args) {
  return new Promise(function(resolve, reject) {
    env.jni.call(handle, method, sig, args || [], function(err, res) {
      if (err) reject(method + '(' + sig + ') on handle ' + handle + ': ' + err);
      else resolve(res);
    });
  });
}

function available(env) {
  return !!(env && ((env.location && env.location.get) || (env.jni && env.jni.getService)));
}

function getService(env, name) {
  return new Promise(function(resolve, reject) {
    if (!env.jni || !env.jni.getService) { reject('no location on this host'); return; }
    env.jni.getService(name, function(err, h) {
      if (err) reject('getService(' + name + '): ' + err);
      else if (!h || h < 1) reject('getService(' + name + '): invalid handle ' + h);
      else resolve(h);
    });
  });
}

function javaString(env, value) {
  if (typeof value === 'string') return Promise.resolve(value);
  if (!value || value < 1) return Promise.resolve('');
  return call(env, value, 'toString', '()Ljava/lang/String;', [])
    .then(function(s) {
      env.jni.release(value);
      return s || '';
    }, function(e) {
      try { env.jni.release(value); } catch(_) {}
      throw e;
    });
}

// readLocation(env, locHandle) → {lat, lng, acc, time, provider}
function readLocation(env, h) {
  var lat, lng, acc, time, provider;
  return call(env, h, 'getLatitude', '()D', [])
    .then(function(v) { lat = v; return call(env, h, 'getLongitude', '()D', []); })
    .then(function(v) { lng = v; return call(env, h, 'getAccuracy', '()F', []); })
    .then(function(v) { acc = v; return call(env, h, 'getTime', '()J', []); })
    .then(function(v) { time = Number(v) || 0; return call(env, h, 'getProvider', '()Ljava/lang/String;', []); })
    .then(function(v) { return javaString(env, v); })
    .then(function(v) {
      provider = v || '';
      return {
        lat: Number(lat),
        lng: Number(lng),
        acc: Number(acc),
        time: time,
        age: time > 0 ? Date.now() - time : null,
        provider: provider
      };
    }).then(function(loc) {
    env.jni.release(h);
    return loc;
  }, function(e) {
    try { env.jni.release(h); } catch(_) {}
    throw e;
  });
}

function get(env, opts) {
  sweepFresh();
  opts = opts || {};
  if (env.location && env.location.get) return nativeLocation(env, opts, false);
  var sources = opts.src ? [opts.src] : DEFAULT_TRY;
  return getService(env, 'location').then(function(lm) {
    // Collect every source's last-known fix and return the FRESHEST one (newest
    // `time`), not just the first non-null. getLastKnownLocation is cache-only,
    // so GPS often hands back a fix that's hours/days stale (last outdoor lock)
    // while the network/fused provider has a recent indoor fix. Picking the
    // newest timestamp avoids centering the map on a stale city.
    var found = [];
    function tryNext(i) {
      if (i >= sources.length) {
        env.jni.release(lm);
        if (!found.length) return Promise.reject('no fix from ' + sources.join(','));
        return bestCached(found);
      }
      var src = sources[i];
      return new Promise(function(resolve, reject) {
        env.jni.call(lm, 'getLastKnownLocation',
          '(Ljava/lang/String;)Landroid/location/Location;',
          [src], function(err, h) {
            if (err) { reject(err); return; }
            // Bridge returns -1 (not 0) for a null jobject, so a provider with
            // no last-known fix comes back as h<1. Treat any non-positive handle
            // as "no fix" and fall through to the next source — never deref it.
            if (!h || h < 1) { resolve(null); return; }
            readLocation(env, h).then(function(loc) {
              loc.src = src;
              resolve(loc);
            }, reject);
          });
      }).then(function(loc) {
        if (loc) found.push(loc);
        return tryNext(i + 1);
      });
    }
    return tryNext(0);
  });
}

// The freshest fix, unless one almost as fresh (within RECENT_MS of it) is
// more accurate: a 94 s old GPS fix at ±3 m beats a 64 s old network one at
// ±177 m, but an hours-old GPS fix never beats a recent network one.
var RECENT_MS = 120000;
function bestCached(found) {
  found.sort(function(a, b) { return (b.time || 0) - (a.time || 0); });
  var best = found[0];
  for (var i = 1; i < found.length; i++) {
    var f = found[i];
    if ((best.time || 0) - (f.time || 0) <= RECENT_MS && f.acc < best.acc) best = f;
  }
  return best;
}

// Object args a LocationListener method hands JS, which JS must release.
// Only these: an int arg (onStatusChanged's status, onFlushComplete's code)
// is also a number, and releasing it as a handle frees someone else's slot.
// onLocationChanged is handled where it is read.
function releaseObjectArgs(env, method, args) {
  if (method === 'onStatusChanged' && args && args[2] > 0) env.jni.release(args[2]);
}

// getFresh(env, {src|sources}) → Promise<{lat, lng, acc, time, age, src, provider, fresh}>
//
// Actively requests a *live* fix via requestLocationUpdates instead of replaying
// the cache. getLastKnownLocation can hand back a fix that's hours/days old; this
// forces the OS to produce a current one. Resolves with the first fix to arrive
// from any requested provider, then removes the listener.
//
// One shared LocationListener proxy is registered against every source, so first
// fix wins and a single removeUpdates() tears everything down (no cross-proxy
// release race). There is no setTimeout in the engine (only env.timer /
// env.timeout, bound to the calling widget), so this has NO internal timeout — callers should take get() (last-known) as the immediate value and
// treat a getFresh result as an upgrade when it lands.
var FRESH_TRY = ['gps', 'network'];

var FRESH_TIMEOUT_MS = 30000;
var _fresh = [];   // pending getFresh requests: {until, abort}

function dropFresh(e) { var i = _fresh.indexOf(e); if (i >= 0) _fresh.splice(i, 1); }

function sweepFresh() {
  var now = Date.now();
  for (var i = _fresh.length - 1; i >= 0; i--) {
    if (_fresh[i].until <= now) { var e = _fresh[i]; _fresh.splice(i, 1); e.abort(); }
  }
}

function getFresh(env, opts) {
  sweepFresh();
  opts = opts || {};
  if (env.location && env.location.request) return nativeLocation(env, opts, true);
  var sources = opts.src ? [opts.src] : (opts.sources || FRESH_TRY);
  return getService(env, 'location').then(function(lm) {
    return new Promise(function(resolve, reject) {
      var done = false, cb = -1;
      // No fix (indoors, GPS off) used to leave the listener and its
      // handles registered forever, and the caller waiting with it. There
      // is no setTimeout here: the next get/getFresh/watch sweeps it.
      var entry = { until: Date.now() + (opts.timeoutMs || FRESH_TIMEOUT_MS), abort: function() {
        if (done) return;
        done = true;
        cleanup();
        reject('timeout');
      } };
      _fresh.push(entry);
      // Any settle (fix, error, timeout) takes it off the sweep list.
      var res0 = resolve, rej0 = reject;
      resolve = function(v) { dropFresh(entry); res0(v); };
      reject = function(e) { dropFresh(entry); rej0(e); };

      // env.jni.call resolves handle args on the worker thread when the call
      // runs, while release() frees the slot right now. Releasing a handle
      // just after queuing a call that uses it hands Java NULL or whatever
      // object reused the slot. So every release below waits for the
      // callback of the last call that uses that handle.
      function cleanup() {
        if (cb >= 0) {
          var c = cb;
          cb = -1;
          env.jni.call(lm, 'removeUpdates',
            '(Landroid/location/LocationListener;)V', [c], function() {
              env.jni.release(c);
              env.jni.release(lm);
            });
        } else {
          env.jni.release(lm);
        }
      }

      env.jni.callStatic('android/os/Looper', 'getMainLooper',
        '()Landroid/os/Looper;', [], function(le, looper) {
          if (le || !looper || looper < 0) {
            env.jni.release(lm);
            reject(le || 'no main looper');
            return;
          }
          function deliver(loc) {
            loc.src = loc.provider || sources.join('+');
            loc.fresh = true;
            cleanup();
            resolve(loc);
          }

          cb = env.jni.createProxy('android/location/LocationListener',
            function(method, args) {
              // Release every object arg we won't keep; the Location handle from
              // onLocationChanged is consumed by readLocation below.
              if (method === 'onLocationChanged' && args && args[0] > 0) {
                if (done) { env.jni.release(args[0]); return; }
                done = true;
                var h = args[0];
                // Newer Android delivers the batch overload onLocationChanged(
                // List<Location>); older delivers a single Location. A List has
                // size(); a Location doesn't — probe to tell them apart.
                env.jni.call(h, 'size', '()I', [], function(serr, n) {
                  if (!serr && typeof n === 'number') {
                    var idx = n > 0 ? n - 1 : 0; // freshest is last
                    env.jni.call(h, 'get', '(I)Ljava/lang/Object;', [idx], function(gerr, locH) {
                      env.jni.release(h);
                      if (gerr || !locH || locH < 0) { cleanup(); reject(gerr || 'empty list'); return; }
                      readLocation(env, locH).then(deliver, function(e) { cleanup(); reject(e); });
                    });
                  } else {
                    readLocation(env, h).then(deliver, function(e) { cleanup(); reject(e); });
                  }
                });
              } else releaseObjectArgs(env, method, args);
            });
          if (cb < 0) {
            env.jni.release(looper);
            env.jni.release(lm);
            reject('listener proxy failed');
            return;
          }

          // Release looper only once every request has run: a stale handle
          // here became the Looper of the delivery Handler, and the next fix
          // crashed the process in MessageQueue.enqueueMessage.
          var pending = sources.length;
          if (pending === 0) { env.jni.release(looper); cleanup(); reject('no providers asked'); return; }
          for (var i = 0; i < sources.length; i++) {
            env.jni.call(lm, 'requestLocationUpdates',
              '(Ljava/lang/String;JFLandroid/location/LocationListener;Landroid/os/Looper;)V',
              [sources[i], 0, 0, cb, looper], function(re) {
                // Unknown/disabled provider throws; ignore and rely on the others.
                if (--pending === 0) env.jni.release(looper);
              });
          }
        });
    });
  });
}

// watch(env, onFix, {sources, minMs}) -> {stop()} | null
//
// Keeps one listener on gps + network until stop(): what navigation needs. A
// getFresh() per poll turns GPS on and off again and resolves with whichever
// provider answers first, which is network (±500 m) every time. onFix gets
// every fix ({lat, lng, acc, time, age, src}) from a JNI callback, where there
// is no active widget: keep it in plain variables. null on a host without a
// JNI LocationManager (iOS/testbed env.location): poll getFresh there.
//
// The Java listener outlives a hot reload (only its JS callback is dropped),
// so its handles are parked in cacheShared('_locWatch') and the next watch()
// removes a leftover one before registering.
var WATCH_KEY = '_locWatch';

function unwatchParked(env) {
  var w = env.cacheShared && env.cacheShared(WATCH_KEY);
  if (!w || !w.lm) return;
  env.cacheShared(WATCH_KEY, null);
  env.jni.call(w.lm, 'removeUpdates', '(Landroid/location/LocationListener;)V', [w.cb], function() {
    env.jni.release(w.cb);
    env.jni.release(w.lm);
  });
}

function watch(env, onFix, opts) {
  sweepFresh();
  opts = opts || {};
  if (!env.jni || !env.jni.getService || !env.jni.createProxy || !env.jni.pin) return null;
  unwatchParked(env);
  var sources = opts.sources || ['gps', 'network'];
  var minMs = opts.minMs || 1000;
  var w = { stopped: false, lm: 0, cb: 0 };

  function emit(loc) {
    if (w.stopped) return;
    loc.src = loc.provider || '';
    try { onFix(loc); } catch (e) {}
  }

  getService(env, 'location').then(function(lm) {
    if (w.stopped) { env.jni.release(lm); return; }
    env.jni.callStatic('android/os/Looper', 'getMainLooper', '()Landroid/os/Looper;', [], function(le, looper) {
      if (le || !looper || looper < 0 || w.stopped) {
        if (looper > 0) env.jni.release(looper);
        env.jni.release(lm);
        return;
      }
      var cb = env.jni.createProxy('android/location/LocationListener', function(method, args) {
        if (method === 'onLocationChanged' && args && args[0] > 0) {
          var h = args[0];
          if (w.stopped) { env.jni.release(h); return; }
          // A batch (List<Location>) on newer Android, one Location on older.
          env.jni.call(h, 'size', '()I', [], function(serr, n) {
            if (!serr && typeof n === 'number') {
              env.jni.call(h, 'get', '(I)Ljava/lang/Object;', [n > 0 ? n - 1 : 0], function(gerr, locH) {
                env.jni.release(h);
                if (!gerr && locH > 0) readLocation(env, locH).then(emit, function() {});
              });
            } else {
              readLocation(env, h).then(emit, function() {});
            }
          });
        } else releaseObjectArgs(env, method, args);
      });
      if (cb < 0) { env.jni.release(looper); env.jni.release(lm); return; }
      w.lm = env.jni.pin(lm);
      w.cb = env.jni.pin(cb);
      env.cacheShared(WATCH_KEY, { lm: w.lm, cb: w.cb });
      var pending = sources.length;
      for (var i = 0; i < sources.length; i++) {
        env.jni.call(w.lm, 'requestLocationUpdates',
          '(Ljava/lang/String;JFLandroid/location/LocationListener;Landroid/os/Looper;)V',
          [sources[i], minMs, 0, w.cb, looper], function() {
            // A disabled provider throws; the others still deliver.
            if (--pending === 0) env.jni.release(looper);
          });
      }
    });
  }, function() {});

  return {
    stop: function() {
      if (w.stopped) return;
      w.stopped = true;
      if (!w.lm) return;   // not registered yet: the setup above sees stopped
      var parked = env.cacheShared && env.cacheShared(WATCH_KEY);
      if (parked && parked.cb === w.cb) env.cacheShared(WATCH_KEY, null);
      var lm = w.lm, cb = w.cb;
      env.jni.call(lm, 'removeUpdates', '(Landroid/location/LocationListener;)V', [cb], function() {
        env.jni.release(cb);
        env.jni.release(lm);
      });
    }
  };
}

// sample(env, {n, ms}) -> Promise<[fix, ...]>: run watch() until n fixes (5)
// or ms (20000) have passed, checked as fixes arrive. For checking the
// listener from a shell: node scripts/vibe-data location sample.
function sample(env, opts) {
  opts = opts || {};
  var n = opts.n || 5, ms = opts.ms || 20000, t0 = Date.now(), out = [];
  return new Promise(function(resolve, reject) {
    var w = watch(env, function(loc) {
      out.push({ src: loc.src, acc: Math.round(loc.acc), age: loc.age, dt: Date.now() - t0 });
      if (out.length >= n || Date.now() - t0 >= ms) { w.stop(); resolve(out); }
    });
    if (!w) reject('no location listener on this host');
  });
}

function providers(env) {
  if (env.location && env.location.providers)
    return Promise.resolve().then(function() { return env.location.providers(); });
  return getService(env, 'location').then(function(lm) {
    return call(env, lm, 'getAllProviders', '()Ljava/util/List;', [])
      .then(function(listH) {
        if (!listH) { env.jni.release(lm); return []; }
        return call(env, listH, 'size', '()I', []).then(function(n) {
          var out = [];
          function next(i) {
            if (i >= n) {
              env.jni.release(listH);
              env.jni.release(lm);
              return out;
            }
            return call(env, listH, 'get', '(I)Ljava/lang/Object;', [i])
              .then(function(strH) {
                return javaString(env, strH).then(function(s) {
                  if (s) out.push(s);
                  return next(i + 1);
                });
              });
          }
          return next(0);
        });
      });
  });
}

function nativeLocation(env, opts, fresh) {
  return Promise.resolve().then(function() {
    if ((opts.src && opts.src !== 'corelocation') ||
        (opts.sources && opts.sources.indexOf('corelocation') < 0))
      throw 'This host uses the corelocation provider; GPS/network source selection is unavailable';
    if (fresh) return env.location.request();
    var result = env.location.get();
    if (!result || result.error || !result.data) throw (result && result.error) || 'No cached location available';
    return result.data;
  });
}

// Android runtime grant. permission(env) -> Promise<bool> (true on hosts with
// no runtime grant: iOS asks inside env.location itself). askPermission(env)
// shows the system dialog; Android reports the answer through
// onRequestPermissionsResult, which we don't observe, so callers re-check
// permission() afterwards (the dialog closing repaints the app).
var LOC_PERMS = ['android.permission.ACCESS_FINE_LOCATION',
                 'android.permission.ACCESS_COARSE_LOCATION'];
function permission(env) {
  if (env.location && env.location.get) return Promise.resolve(true);
  if (!env.jni || !env.jni.getActivity) return Promise.resolve(false);
  return new Promise(function(resolve) {
    env.jni.call(env.jni.getActivity(), 'checkSelfPermission',
      '(Ljava/lang/String;)I', [LOC_PERMS[0]], function(err, r) {
        if (!err && r === 0) { resolve(true); return; }
        env.jni.call(env.jni.getActivity(), 'checkSelfPermission',
          '(Ljava/lang/String;)I', [LOC_PERMS[1]], function(err2, r2) {
            resolve(!err2 && r2 === 0);
          });
      });
  });
}
function askPermission(env) {
  if (!env.jni || !env.jni.newArray || !env.jni.getActivity) return Promise.resolve(false);
  return new Promise(function(resolve) {
    env.jni.newArray('java/lang/String', 2, function(err, perms) {
      if (err) { resolve(false); return; }
      env.jni.setElement(perms, 0, LOC_PERMS[0], function() {
        env.jni.setElement(perms, 1, LOC_PERMS[1], function() {
          env.jni.call(env.jni.getActivity(), 'requestPermissions', '([Ljava/lang/String;I)V',
            [perms, 1], function(err2) {
              env.jni.release(perms);
              resolve(!err2);
            });
        });
      });
    });
  });
}

module.exports = {
  available: available,
  permission: permission,
  askPermission: askPermission,
  get: get,
  getFresh: getFresh,
  watch: watch,
  sample: sample,
  providers: providers
};
