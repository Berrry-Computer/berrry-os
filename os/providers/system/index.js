// system provider — basic device info from env.system + a few JNI peeks.
//
// Methods:
//   info(env)       → {time, battery, screen, scale}
//   time(env)       → epoch ms
//   battery(env)    → 0-100 or null

function info(env) {
  var sys = env.system || {};
  var time = sys.time
    ? (typeof sys.time === 'object' && sys.time.getTime
        ? sys.time.getTime() : Number(sys.time))
    : Date.now();
  // JNI BatteryManager read; null until it lands (env.system.battery is a bogus
  // constant 100 when the sysfs node is SELinux-blocked, so don't fall back to it).
  var bat = (typeof batteryLevel === 'function') ? batteryLevel(env) : null;
  return Promise.resolve({
    time: time,
    iso: new Date(time).toISOString(),
    battery: bat,
    screen: env.screen || null,
    scale: env.scale || 1
  });
}

// ApplicationExitInfo.REASON_* (API 30+)
var EXIT_REASONS = ['unknown', 'exit_self', 'signaled', 'low_memory', 'crash',
  'crash_native', 'anr', 'initialization_failure', 'permission_change',
  'excessive_resource_usage', 'user_requested', 'user_stopped',
  'dependency_died', 'other', 'freezer', 'package_state_change',
  'package_updated'];

// exits(env, {limit}) → why this app's past processes died (newest first),
// from ActivityManager.getHistoricalProcessExitReasons. Silent kills (lmkd,
// signals, native crashes with no logcat line) show up here.
function exits(env, args) {
  if (!env.jni) return Promise.reject(new Error('needs Android JNI'));
  var limit = (args && args.limit) || 10;
  return new Promise(function(resolve, reject) {
    env.jni.getService('activity', function(err, am) {
      if (err || am == null) return reject(new Error('no ActivityManager: ' + err));
      try {
        var list = env.jni.callSync(am, 'getHistoricalProcessExitReasons',
          '(Ljava/lang/String;II)Ljava/util/List;', [null, 0, limit]);
        var n = env.jni.callSync(list, 'size', '()I', []);
        var out = [];
        for (var i = 0; i < n; i++) {
          var e = env.jni.callSync(list, 'get', '(I)Ljava/lang/Object;', [i]);
          var c = function(m, sig) { return env.jni.callSync(e, m, sig, []); };
          var reason = c('getReason', '()I');
          var ts = c('getTimestamp', '()J');
          out.push({
            time: new Date(ts).toISOString(),
            pid: c('getPid', '()I'),
            reason: EXIT_REASONS[reason] || reason,
            status: c('getStatus', '()I'),
            importance: c('getImportance', '()I'),
            pssKb: c('getPss', '()J'),
            rssKb: c('getRss', '()J'),
            description: c('getDescription', '()Ljava/lang/String;')
          });
          if (env.jni.release) env.jni.release(e);
        }
        if (env.jni.release) { env.jni.release(list); env.jni.release(am); }
        resolve(out);
      } catch (ex) { reject(ex); }
    });
  });
}

// screen(env, {on}) -> {held}: the navigation screen lock (lib/_android.js
// keepScreenOn), set when `on` is given, and whether it is held now. For
// checking from a shell: node scripts/vibe-data --raw '{"provider":"system",
// "method":"screen","args":{"on":true}}'
// stats -> {net:{rx,tx}, battery:{level,currentMa,charging}, disk:{total,free}}:
// the counters app.sysmon graphs (lib/_sysstats.js). Disk and the battery
// handle are looked up async on first use, so this waits briefly for them.
function stats(env) {
  var s = require('../../../lib/_sysstats.js');
  return new Promise(function(resolve) {
    var tries = 0;
    (function look() {
      var out = { net: s.netBytes(env), battery: s.battery(env), disk: s.disk(env) };
      if ((out.disk && out.battery.currentMa != null) || tries++ >= 20 || !env.jni) { resolve(out); return; }
      env.jni.call(env.jni.getActivity(), 'hashCode', '()I', [], look);
    })();
  });
}

function screen(env, args) {
  var android = require('../../../lib/_android.js');
  if (args && args.on != null) android.keepScreenOn(env, !!args.on);
  return new Promise(function(resolve) {
    var tries = 0;
    (function look() {
      var n = env.cacheShared('_screenWake');
      var want = args && args.on != null ? !!args.on : null;
      // Taking the lock is a few async calls: wait for it to settle.
      if (want === true && !n && tries++ < 50) { env.jni.call(env.jni.getActivity(), 'hashCode', '()I', [], look); return; }
      if (!n) { resolve({ held: false }); return; }
      env.jni.call(n, 'isHeld', '()Z', [], function(err, held) { resolve({ held: !err && !!held, handle: n }); });
    })();
  });
}

// permission --name CALL_PHONE -> {name, granted}: the app's runtime grant
// (checkSelfPermission). A bare name gets the android.permission. prefix.
function permission(env, args) {
  if (!env.jni) return Promise.reject(new Error('needs Android JNI'));
  var name = String((args && args.name) || '');
  if (!name) return Promise.reject(new Error('--name required'));
  if (name.indexOf('.') < 0) name = 'android.permission.' + name;
  return new Promise(function(resolve, reject) {
    env.jni.call(env.jni.getActivity(), 'checkSelfPermission', '(Ljava/lang/String;)I', [name], function(err, r) {
      if (err) reject(new Error(String(err))); else resolve({ name: name, granted: r === 0 });
    });
  });
}

// jniFree(env) -> {free}: free JNI handle slots, counted by taking handles
// (getService) until the table refuses, then giving them all back. For leak
// hunting: compare before and after an action (node scripts/vibe-data --raw
// '{"provider":"system","method":"jniFree"}'). While it runs (~1 s) the table
// is full on purpose: other JNI calls fail and logcat says 'Handle table
// full!'. Don't poll it.
function jniFree(env) {
  return new Promise(function(resolve) {
    var got = [];
    (function take() {
      env.jni.getService('power', function(err, h) {
        if (err || !h || h < 1 || got.length >= 300) {
          for (var i = 0; i < got.length; i++) env.jni.release(got[i]);
          resolve({ free: got.length });
          return;
        }
        got.push(env.jni.pin(h));
        take();
      });
    })();
  });
}

// jni(env) -> {used, max, free, origins}: the handle table by provenance
// (env.jni.stats, native), sorted biggest first; falls back to jniFree on an
// older .so. node scripts/vibe-data system jni.
function jni(env) {
  if (!env.jni) return Promise.reject('no env.jni on this host');
  if (!env.jni.stats) return jniFree(env).then(function(r) { r.note = 'no env.jni.stats: old .so'; return r; });
  var st = env.jni.stats(), list = [];
  for (var k in st.origins) list.push([k, st.origins[k]]);
  list.sort(function(a, b) { return b[1] - a[1]; });
  var origins = {};
  for (var i = 0; i < list.length; i++) origins[list[i][0]] = list[i][1];
  return Promise.resolve({ used: st.used, max: st.max, free: st.max - st.used, origins: origins });
}

// defaults -> {sms, phone}: does Berrry hold the default SMS / phone app role.
function defaults(env) {
  if (!env.jni) return Promise.reject(new Error('needs Android JNI'));
  var act = env.jni.getActivity();
  function ask(m) { try { return env.jni.callSync(act, m, '()Z', []) === true; } catch (e) { return null; } }
  return Promise.resolve({ sms: ask('isDefaultSms'), phone: ask('isDefaultDialer') });
}

// hit(env, {id, x, y}) -> {layers}: each layer carrying hit id `id` and
// whether a tap at screen (x, y) reaches it (opacity, clip, local point,
// size). For a button that draws but does not answer: vibe-data system hit
// --id back_btn --x 47 --y 43. Needs env.layers.debugHit (native).
function hit(env, args) {
  args = args || {};
  if (!env.layers || !env.layers.debugHit) return Promise.reject('no env.layers.debugHit: old .so');
  var out = env.layers.debugHit(String(args.id || 'back_btn'), +args.x || 0, +args.y || 0);
  return Promise.resolve({ layers: out ? out.trim().split('\n') : [] });
}

// Open the user-controlled default Home chooser through the foreground app.
function homeSettings(env) {
  return new Promise(function(resolve, reject) {
    require('_android').openSettings(env, 'android.settings.HOME_SETTINGS', function(err) {
      if (err) reject(new Error(String(err)));
      else resolve({ opened: true });
    });
  });
}

module.exports = {
  homeSettings: homeSettings,
  hit: hit,
  stats: stats,
  screen: screen,
  defaults: defaults,
  jni: jni,
  jniFree: jniFree,
  permission: permission,
  info: info,
  exits: exits,
  time: function(env) {
    return info(env).then(function(d) { return d.time; });
  },
  battery: function(env) {
    return info(env).then(function(d) { return d.battery; });
  }
};
