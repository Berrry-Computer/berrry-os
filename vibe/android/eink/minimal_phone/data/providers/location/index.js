// Location provider — native env.location when available, Android env.jni otherwise.
// Android requires ACCESS_COARSE_LOCATION or ACCESS_FINE_LOCATION in manifest.
// Native hosts report their own source names; iOS uses corelocation and keeps
// the system's approximate/full accuracy choice in the returned acc field.
//
// Methods:
//   get(env, {src})        → Promise<{lat, lng, acc, time, age, src, provider}>
//                            src: 'gps' | 'network' | 'passive' | 'fused' (default: try gps→network)
//   providers(env)         → Promise<[provider names]>
//   available(env)         → bool: this host has a location backend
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
        found.sort(function(a, b) { return (b.time || 0) - (a.time || 0); });
        return found[0];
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

function getFresh(env, opts) {
  opts = opts || {};
  if (env.location && env.location.request) return nativeLocation(env, opts, true);
  var sources = opts.src ? [opts.src] : (opts.sources || FRESH_TRY);
  return getService(env, 'location').then(function(lm) {
    return new Promise(function(resolve, reject) {
      var done = false, cb = -1;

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
              } else if (args) {
                for (var k = 0; k < args.length; k++)
                  if (typeof args[k] === 'number' && args[k] > 0) env.jni.release(args[k]);
              }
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

module.exports = {
  available: available,
  get: get,
  getFresh: getFresh,
  providers: providers
};
