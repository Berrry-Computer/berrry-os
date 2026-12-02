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
//   shellStats(env) -> what scripts/shell-helper/sysmon.sh wrote (run as the
//                    adb shell user via scripts/adb-self.sh), or null when it
//                    is missing or stale: {stat (raw /proc/stat text), load,
//                    net:{rx,tx}, diskBytes, thermal:[{type,c}], battery:
//                    {level,currentMa,tempC,charging}, top:[{cpu,res,name}]}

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

var SHELL_FILE = 'sysmon-shell.txt';
var SHELL_STALE_MS = 10000;

function shellStats(env) {
  var st = env.fs.stat(SHELL_FILE);
  if (!st || Date.now() - st.mtime > SHELL_STALE_MS) return null;
  var txt = env.fs.readHead(SHELL_FILE, 131072);
  if (!txt) return null;
  var sec = {};
  txt.split(/^@@ /m).forEach(function(block) {
    var nl = block.indexOf('\n');
    if (nl > 0) sec[block.slice(0, nl).trim()] = block.slice(nl + 1);
  });
  var out = { stat: sec.stat && /^cpu /m.test(sec.stat) ? sec.stat : null };

  var ld = (sec.load || '').trim().split(/\s+/);
  if (ld.length >= 3 && ld[0] !== '') out.load = [+ld[0], +ld[1], +ld[2]];

  if (sec.net) {
    var rx = 0, tx = 0, seen = false;
    sec.net.split('\n').forEach(function(line) {
      var m = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
      if (!m || m[1] === 'lo') return;
      var f = m[2].trim().split(/\s+/);
      rx += +f[0] || 0; tx += +f[8] || 0; seen = true;
    });
    if (seen) out.net = { rx: rx, tx: tx };
  }

  // Whole disks only (partitions and dm devices would count bytes twice).
  if (sec.disk) {
    var bytes = 0, any = false;
    sec.disk.split('\n').forEach(function(line) {
      var f = line.trim().split(/\s+/);
      if (f.length < 10 || !/^(sd[a-z]+|mmcblk\d+|nvme\d+n\d+|vd[a-z]+)$/.test(f[2])) return;
      bytes += ((+f[5] || 0) + (+f[9] || 0)) * 512;   // sectors read + written
      any = true;
    });
    if (any) out.diskBytes = bytes;
  }

  if (sec.thermal) {
    out.thermal = [];
    sec.thermal.split('\n').forEach(function(line) {
      var m = /^(\S+)\s+(-?[\d.]+)$/.exec(line.trim());
      if (!m) return;
      var v = +m[2];
      var c = Math.abs(v) >= 1000 ? v / 1000 : v;    // sysfs millidegrees, or HAL °C
      if (c > 0 && c < 150) out.thermal.push({ type: m[1], c: c });
    });
  }

  if (sec.battery) {
    var kv = {};
    sec.battery.split('\n').forEach(function(line) {
      var i = line.indexOf(' ');
      if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1).trim();
    });
    var b = {};
    if (kv.capacity !== '' && kv.capacity != null) b.level = +kv.capacity;
    if (kv.current_now) b.currentMa = Math.abs(+kv.current_now) / 1000;
    if (kv.temp) b.tempC = +kv.temp / 10;
    if (kv.status) b.charging = /^(Charging|Full)/.test(kv.status);
    out.battery = b;
  }

  if (sec.top) {
    out.top = [];
    sec.top.split('\n').forEach(function(line) {
      var m = /^\s*([\d.]+)\s+(\S+)\s+(.+)$/.exec(line);
      if (m) out.top.push({ cpu: +m[1], res: m[2], name: m[3].trim() });
    });
  }
  return out;
}

module.exports = { netBytes: netBytes, battery: battery, disk: disk, shellStats: shellStats };
