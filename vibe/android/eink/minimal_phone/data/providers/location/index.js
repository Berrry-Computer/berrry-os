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
  providers: providers
};
