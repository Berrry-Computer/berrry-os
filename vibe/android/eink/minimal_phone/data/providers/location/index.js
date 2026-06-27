// Location provider — LocationManager via env.jni.
// Requires ACCESS_COARSE_LOCATION or ACCESS_FINE_LOCATION in manifest.
//
// Methods:
//   get(env, {src})        → Promise<{lat, lng, acc, time, age, src, provider}>
//                            src: 'gps' | 'network' | 'passive' | 'fused' (default: try gps→network)
//   providers(env)         → Promise<[provider names]>
//
// Returns null in .data and an error string when no fix is available.

var DEFAULT_TRY = ['gps', 'network', 'passive'];

function call(env, handle, method, sig, args) {
  return new Promise(function(resolve, reject) {
    env.jni.call(handle, method, sig, args || [], function(err, res) {
      if (err) reject(err); else resolve(res);
    });
  });
}

function getService(env, name) {
  return new Promise(function(resolve, reject) {
    env.jni.getService(name, function(err, h) {
      if (err) reject(err); else resolve(h);
    });
  });
}

// readLocation(env, locHandle) → {lat, lng, acc, time, provider}
function readLocation(env, h) {
  return Promise.all([
    call(env, h, 'getLatitude',  '()D', []),
    call(env, h, 'getLongitude', '()D', []),
    call(env, h, 'getAccuracy',  '()F', []),
    call(env, h, 'getTime',      '()J', []),
    call(env, h, 'getProvider',  '()Ljava/lang/String;', [])
  ]).then(function(vals) {
    var time = Number(vals[3]) || 0;
    return {
      lat: Number(vals[0]),
      lng: Number(vals[1]),
      acc: Number(vals[2]),
      time: time,
      age: time > 0 ? Date.now() - time : null,
      provider: vals[4] || ''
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
// release race). There is no setTimeout in the JSC bridge, so this has NO internal
// timeout — callers should take get() (last-known) as the immediate value and
// treat a getFresh result as an upgrade when it lands.
var FRESH_TRY = ['gps', 'network'];

function getFresh(env, opts) {
  opts = opts || {};
  var sources = opts.src ? [opts.src] : (opts.sources || FRESH_TRY);
  return getService(env, 'location').then(function(lm) {
    return new Promise(function(resolve, reject) {
      var done = false, cb = -1;

      function cleanup() {
        if (cb >= 0) {
          env.jni.call(lm, 'removeUpdates',
            '(Landroid/location/LocationListener;)V', [cb], function() {});
          env.jni.release(cb);
          cb = -1;
        }
        env.jni.release(lm);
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
          if (cb < 0) { env.jni.release(lm); reject('listener proxy failed'); return; }

          var asked = 0;
          for (var i = 0; i < sources.length; i++) {
            env.jni.call(lm, 'requestLocationUpdates',
              '(Ljava/lang/String;JFLandroid/location/LocationListener;Landroid/os/Looper;)V',
              [sources[i], 0, 0, cb, looper], function(re) {
                // Unknown/disabled provider throws; ignore and rely on the others.
              });
            asked++;
          }
          if (asked === 0) { cleanup(); reject('no providers asked'); }
        });
    });
  });
}

function providers(env) {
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
                // Object handle is a String; pull via toString
                return call(env, strH, 'toString', '()Ljava/lang/String;', [])
                  .then(function(s) {
                    env.jni.release(strH);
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

module.exports = {
  get: get,
  getFresh: getFresh,
  providers: providers
};
