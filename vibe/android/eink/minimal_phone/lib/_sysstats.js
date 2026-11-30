// _sysstats.js -- system counters /proc and /sys do not give an app
// (app.sysmon). Layer-4 platform lib.
//
//   Android  TrafficStats (network totals), BatteryManager (level, current,
//            charging), File.getTotalSpace/getUsableSpace on the data
//            partition. SELinux denies /proc/net/dev, /sys/class/net,
//            /sys/class/power_supply and /sys/block to apps.
//   Others   /proc/net/dev and /sys/class/power_supply where readable (Kindle
//            runs as root); env.system.battery for the level.
//
//   netBytes(env) -> {rx, tx} cumulative bytes, or null
//   battery(env)  -> {level, currentMa, charging} (fields null when unknown)
//   disk(env)     -> {total, free} bytes of the data partition, or null

var _dataDir = null;        // java.io.File for the data partition
var _bm = null;             // BatteryManager
var _bmPending = false;

function readText(env, path) {
  var s = env.fs.readHead(path, 16384);
  return s ? s : null;
}

function netBytes(env) {
  if (hasJni(env) && env.jni.callStaticSync) {
    try {
      var rx = env.jni.callStaticSync('android/net/TrafficStats', 'getTotalRxBytes', '()J', []);
      var tx = env.jni.callStaticSync('android/net/TrafficStats', 'getTotalTxBytes', '()J', []);
      if (rx >= 0 && tx >= 0) return { rx: rx, tx: tx };
    } catch (e) { /* fall through to /proc */ }
  }
  var s = readText(env, '/proc/net/dev');
  if (!s) return null;
  var rxS = 0, txS = 0, seen = false;
  s.split('\n').forEach(function(line) {
    var m = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
    if (!m || m[1] === 'lo') return;
    var f = m[2].trim().split(/\s+/);
    rxS += +f[0] || 0;
    txS += +f[8] || 0;
    seen = true;
  });
  return seen ? { rx: rxS, tx: txS } : null;
}

function battery(env) {
  var out = { level: batteryLevel(env), currentMa: null, charging: null };
  if (hasJni(env) && env.jni.callSync) {
    if (!_bm && !_bmPending) {
      _bmPending = true;
      env.jni.getService('batterymanager', function(err, bm) {
        _bmPending = false;
        if (!err && bm != null) _bm = bm;
      });
    }
    if (_bm) {
      try {
        // BATTERY_PROPERTY_CURRENT_NOW == 2, in microamps (sign is vendor-defined).
        var ua = env.jni.callSync(_bm, 'getIntProperty', '(I)I', [2]);
        if (typeof ua === 'number' && ua !== -2147483648) out.currentMa = Math.abs(ua) / 1000;
        out.charging = !!env.jni.callSync(_bm, 'isCharging', '()Z', []);
      } catch (e) { _bm = null; }
    }
    return out;
  }
  var base = '/sys/class/power_supply/battery/';
  var cur = parseInt(readText(env, base + 'current_now'), 10);
  if (cur) out.currentMa = Math.abs(cur) / 1000;
  var st = readText(env, base + 'status');
  if (st) out.charging = /^(Charging|Full)/.test(st.trim());
  if (out.level == null) {
    var cap = parseInt(readText(env, base + 'capacity'), 10);
    if (cap >= 0) out.level = cap;
  }
  return out;
}

function disk(env) {
  if (!hasJni(env) || !env.jni.callSync || !env.jni.callStaticSync) return null;
  try {
    if (!_dataDir) _dataDir = env.jni.callStaticSync('android/os/Environment',
      'getDataDirectory', '()Ljava/io/File;', []);
    var total = env.jni.callSync(_dataDir, 'getTotalSpace', '()J', []);
    var free = env.jni.callSync(_dataDir, 'getUsableSpace', '()J', []);
    return total > 0 ? { total: total, free: free } : null;
  } catch (e) { _dataDir = null; return null; }
}

module.exports = { netBytes: netBytes, battery: battery, disk: disk };
