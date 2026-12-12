// Android tiles for Home. JNI callbacks only write module memory.
var android = require('_android');
var apps = null, scanning = false, scannedAt = 0;
var icons = {}, generation = 0, launches = [], error = '';
var PREFIX = 'android:';
function supported(env) { return typeof hasJni === 'function' && hasJni(env); }
function sync(env) {
  if (!supported(env)) return [];
  if (!scanning && Date.now() - scannedAt > 60000) {
    scanning = true;
    scannedAt = Date.now();
    android.listApps(env, function(err, list) {
      scanning = false;
      if (err) { error = 'Could not refresh Android apps'; return; }
      error = '';
      var seen = {};
      apps = (list || []).filter(function(a) {
        if (!a.pkg || a.pkg === 'com.vibe.os' || seen[a.pkg]) return false;
        seen[a.pkg] = true; return true;
      }).map(function(a) {
        return { spec: PREFIX + a.pkg, label: a.label, section: 'Android apps' };
      });
    });
  }
  return apps;
}
function launch(env, spec) {
  if (spec === 'android-home-settings') {
    android.openSettings(env, 'android.settings.HOME_SETTINGS'); return true;
  }
  if (spec.indexOf(PREFIX) !== 0) return false;
  android.launchApp(env, spec.slice(PREFIX.length), function(err) {
    if (err) error = 'Could not open app. Refresh Apps and try again.';
    else { error = ''; launches.push({ spec: spec, at: Date.now() }); }
  });
  return true;
}
function drain() { var out = launches; launches = []; return out; }
function icon(env, spec) {
  if (spec.indexOf(PREFIX) !== 0) return null;
  var pkg = spec.slice(PREFIX.length);
  if (!icons[pkg]) {
    icons[pkg] = 'pending';
    android.appIconLuma(env, pkg, 96, function(err, luma) {
      icons[pkg] = !err && luma ? luma : 'failed'; generation++;
    });
  }
  return icons[pkg] instanceof Uint8Array ? icons[pkg] : null;
}
module.exports = { sync: sync, launch: launch, drain: drain, icon: icon,
  supported: supported, generation: function() { return generation; },
  pending: function() {
    return scanning || Object.keys(icons).some(function(k) { return icons[k] === 'pending'; });
  }, error: function() { return error; }
};
