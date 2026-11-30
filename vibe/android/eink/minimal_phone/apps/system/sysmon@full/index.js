// Live resource monitor as sweep graphs, three pages: CPU / memory / Berrry's
// own process; battery / network / disk; temperature / load / top processes.
// The third page and exact CPU need scripts/adb-self.sh sysmon: a helper
// running as the adb shell user that dumps what the app cannot read. Android sandboxes most of /proc (stat, loadavg, net/dev and thermal
// are SELinux-denied for apps), so CPU load comes from what an app may read:
// /proc/stat where it is open (Kindle, root hosts), otherwise per-core cpuidle
// residency. /proc files report size 0, so they go through readHead, not
// readAbs (which sizes the read from the file length and gets nothing).
var INTERVALS = [1000, 2000, 5000];
var CAP = 120;                          // slots per graph
var SWEEP_GAP = 3;                      // blank slots ahead of the write head
var CPU_DIR = '/sys/devices/system/cpu';
var PAGES = 3;
var stats = require('./_sysstats.js');

var hist = newHist();
var last = null;                        // previous raw counters
var cur = null;                         // latest derived values
var probe = null;                       // per-core paths, found once
var samples = 0;

module.exports = {
  name: 'app.sysmon',
  params: {},

  init(env) {
    initState(env, { interval: 2000, page: 0 });
    sample(env);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var inp = env.input || {}, hit = inp.hit;
      var page = env.state.page || 0, before = page;
      if (inp.swipe && inp.swipe.active) page += inp.swipe.dir === 'left' ? 1 : inp.swipe.dir === 'right' ? -1 : 0;
      if (inp.key === 'ArrowRight' || hit === '_page_next') page++;
      if (inp.key === 'ArrowLeft' || hit === '_page_prev') page--;
      page = clamp(page, 0, PAGES - 1);
      if (page !== before) { env.state.page = page; return true; }
      if (hit === 'rate') {
        var i = INTERVALS.indexOf(env.state.interval);
        env.state.interval = INTERVALS[(i + 1) % INTERVALS.length];
        env.cancelTimers();
        env.timer(env.state.interval);
        return true;
      }
      if (hit === 'clear') {
        hist = newHist();
        return true;
      }
      return handleBack(env);
    });
  },

  render(ctx, env) {
    var now = Date.now();
    if (!last || now - last.t >= env.state.interval - 150) sample(env);
    env.timer(env.state.interval);

    ctx.clear('#FFFFFF');
    var y0 = drawHeader(ctx, env, 'Monitor', { actions: [{ label: 'Clear', id: 'clear' },
      { label: (env.state.interval / 1000) + 's · ' +
        Math.round(CAP * env.state.interval / 60000) + 'm', id: 'rate' }] }) + GAP;

    var labelH = FONT.label + GAP;
    var pagerH = uiCompactPagerHeight(env);
    var x = PAD, w = env.w - PAD * 2;
    var c = cur || {};
    var y = y0;
    var gapH = GAP * 2;
    var page = env.state.page || 0;
    var cores = page === 0 && c.cores ? c.cores : [];
    var coreH = cores.length ? uiSize(56, env, { min: 48, max: 96 }) : 0;
    var avail = env.h - y0 - GAP - pagerH - labelH * 3 - coreH - gapH * 2;
    var gh = Math.max(60, Math.floor(avail / 3));

    function panel(title, right, series, opts) {
      sectionLabel(ctx, env, title, y, { right: right || '' });
      y += labelH;
      graph(ctx, env, x, y, w, gh, series, opts);
      y += gh;
    }

    if (page === 0) {
      panel('CPU', c.cpu == null ? '' : pct(c.cpu) + (c.ghz ? '  ·  ' + c.ghz.toFixed(1) + ' GHz' : ''),
        hist.cpu, { missing: c.cpu == null, caption: c.src === 'cpuidle' ? 'estimated from idle time' : '' });
      if (coreH) { coreBars(ctx, env, x, y + GAP, w, coreH - GAP, cores); y += coreH; }
      y += gapH;
      panel('Memory', c.memTotal ? gb(c.memUsed * 1024) + ' of ' + gb(c.memTotal * 1024) +
        ' GB  ·  ' + pct(c.mem) : '', hist.mem, { missing: c.mem == null });
      y += gapH;
      panel('Berrry process', c.app == null ? '' : pct(c.app) +
        (c.rss ? '  ·  ' + Math.round(c.rss / 1024) + ' MB' : '') +
        (c.threads ? '  ·  ' + c.threads + ' thr' : ''), hist.app, { missing: c.app == null });
    } else if (page === 1) {
      var b = c.bat || {};
      panel('Battery', [b.level != null ? b.level + '%' : '',
        b.currentMa != null ? Math.round(b.currentMa) + ' mA' : '',
        b.charging == null ? '' : b.charging ? 'charging' : 'on battery'].filter(Boolean).join('  ·  '),
        hist.bat, { scale: 'mA', missing: c.bat == null || b.currentMa == null,
                    none: 'Current not reported' });
      y += gapH;
      panel('Network', c.rx == null ? '' : '↓ ' + rate(c.rx) + '   ↑ ' + rate(c.tx),
        hist.net, { scale: 'B/s', missing: c.rx == null });
      y += gapH;
      panel('Disk', c.disk ? gb(c.disk.total - c.disk.free) + ' of ' + gb(c.disk.total) +
        ' GB used' : '', hist.io, { scale: 'B/s', caption: c.ioAll ? 'all disks' : 'Berrry I/O',
        missing: c.io == null });
    } else {
      var need = 'Needs the shell helper: adb-self.sh sysmon';
      panel('Temperature', c.tempC == null ? '' : Math.round(c.tempC) + '°C' +
        (c.bat && c.bat.tempC != null ? '  ·  battery ' + c.bat.tempC.toFixed(1) + '°C' : ''),
        hist.temp, { scale: '°C', missing: c.tempC == null, none: need });
      y += gapH;
      panel('Load', c.load ? c.load.map(function(v) { return v.toFixed(2); }).join('  ') : '',
        hist.load, { scale: 'load', missing: !c.load, none: need });
      y += gapH;
      sectionLabel(ctx, env, 'Top processes', y, { right: c.top ? '% of one core' : '' });
      y += labelH;
      topList(ctx, env, x, y, w, gh, c.top, need);
      y += gh;
    }

    drawPageIndicator(ctx, env, page, PAGES, PAD, env.h - GAP - pagerH, w, pagerH);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

// ---- sampling -------------------------------------------------------------

function readText(env, path) {
  var s = env.fs.readHead(path, 8192);
  return s ? s : null;
}

// Each series is a sweep, not a scroll: slot n % CAP takes the sample, left to
// right, and after the right edge it wraps and overwrites the oldest column in
// place. Old pixels never move, so an e-ink frame only changes a sliver at the
// write head instead of the whole graph shifting (and ghosting) every tick.
function newHist() {
  var h = {};
  ['cpu', 'mem', 'app', 'bat', 'net', 'io', 'temp', 'load'].forEach(function(k) { h[k] = { v: [], n: 0 }; });
  return h;
}

function push(series, v) {
  var at = series.n % CAP;
  series.v[at] = v;
  for (var k = 1; k <= SWEEP_GAP; k++) series.v[(at + k) % CAP] = null;
  series.n++;
}

function parseRange(s) {
  var out = [];
  (s || '').trim().split(',').forEach(function(part) {
    if (!part) return;
    var ab = part.split('-');
    var a = parseInt(ab[0], 10), b = ab.length > 1 ? parseInt(ab[1], 10) : a;
    for (var i = a; i <= b; i++) out.push(i);
  });
  return out;
}

function probeCores(env) {
  var ids = parseRange(readText(env, CPU_DIR + '/online'));
  var cores = ids.map(function(id) {
    var base = CPU_DIR + '/cpu' + id;
    var states = (env.fs.readDir(base + '/cpuidle') || []).filter(function(n) {
      return /^state\d+$/.test(n);
    });
    return { id: id, base: base, states: states };
  });
  return { cores: cores };
}

// /proc/stat text (ours, or the shell helper's): aggregate + per-core jiffies.
function parseStat(s) {
  if (!s) return null;
  var out = { total: null, cores: {} };
  s.split('\n').forEach(function(line) {
    var m = /^cpu(\d*)\s+(.*)$/.exec(line);
    if (!m) return;
    var f = m[2].trim().split(/\s+/).map(Number);
    var idle = (f[3] || 0) + (f[4] || 0), all = 0;
    for (var i = 0; i < Math.min(f.length, 8); i++) all += f[i];
    var rec = { idle: idle, all: all };
    if (m[1] === '') out.total = rec; else out.cores[m[1]] = rec;
  });
  return out.total ? out : null;
}

// Sum of cpuidle residency (us) for one core.
function idleUs(env, core) {
  var sum = 0;
  for (var i = 0; i < core.states.length; i++) {
    var v = parseInt(readText(env, core.base + '/cpuidle/' + core.states[i] + '/time'), 10);
    if (v > 0) sum += v;
  }
  return sum;
}

function sample(env) {
  if (!probe) probe = probeCores(env);
  var t = Date.now();
  var raw = { t: t, cores: {} };
  var next = { cores: [] };

  // CPU
  var sh = stats.shellStats(env);
  next.shell = !!sh;
  var ps = parseStat(readText(env, '/proc/stat'));
  if (ps) next.src = '/proc/stat';
  else if (sh && sh.stat) { ps = parseStat(sh.stat); next.src = 'shell'; }
  if (ps) {
    raw.stat = ps;
  } else if (probe.cores.length && probe.cores[0].states.length) {
    probe.cores.forEach(function(c) { raw.cores[c.id] = idleUs(env, c); });
    next.src = 'cpuidle';
  }

  var khzSum = 0, khzN = 0;
  probe.cores.forEach(function(c) {
    var f = parseInt(readText(env, c.base + '/cpufreq/scaling_cur_freq'), 10);
    var busy = null;
    if (last && ps && last.stat && last.stat.cores[c.id] && ps.cores[c.id]) {
      var a = ps.cores[c.id], b = last.stat.cores[c.id];
      var dAll = a.all - b.all;
      if (dAll > 0) busy = 1 - (a.idle - b.idle) / dAll;
    } else if (last && !ps && last.cores[c.id] != null && raw.cores[c.id] != null) {
      var dWall = (t - last.t) * 1000;
      if (dWall > 0) busy = 1 - (raw.cores[c.id] - last.cores[c.id]) / dWall;
    }
    if (busy != null) busy = clamp(busy, 0, 1);
    if (f > 0) { khzSum += f; khzN++; }
    next.cores.push({ id: c.id, busy: busy });
  });
  if (khzN) next.ghz = khzSum / khzN / 1e6;

  if (last && ps && last.stat) {
    var dA = ps.total.all - last.stat.total.all;
    if (dA > 0) next.cpu = clamp(1 - (ps.total.idle - last.stat.total.idle) / dA, 0, 1);
  } else {
    var busySum = 0, n = 0;
    next.cores.forEach(function(c) { if (c.busy != null) { busySum += c.busy; n++; } });
    if (n) next.cpu = busySum / n;
  }

  // Memory
  var mi = readText(env, '/proc/meminfo');
  if (mi) {
    var kv = {};
    mi.split('\n').forEach(function(line) {
      var m = /^(\w+):\s+(\d+)/.exec(line);
      if (m) kv[m[1]] = +m[2];
    });
    if (kv.MemTotal) {
      var avail = kv.MemAvailable != null ? kv.MemAvailable
        : (kv.MemFree || 0) + (kv.Cached || 0) + (kv.Buffers || 0);
      next.memTotal = kv.MemTotal;
      next.memUsed = kv.MemTotal - avail;
      next.mem = next.memUsed / kv.MemTotal;
    }
  }

  // Our own process: utime + stime (clock ticks, USER_HZ 100) and RSS.
  var st = readText(env, '/proc/self/stat');
  if (st) {
    var rest = st.slice(st.lastIndexOf(')') + 2).split(' ');
    raw.ticks = (+rest[11] || 0) + (+rest[12] || 0);   // fields 14, 15
    if (last && last.ticks != null) {
      var dt = (t - last.t) / 1000;
      var ncpu = probe.cores.length || 1;
      if (dt > 0) next.app = clamp((raw.ticks - last.ticks) / 100 / dt / ncpu, 0, 1);
    }
  }
  var ss = readText(env, '/proc/self/status');
  if (ss) {
    var rm = /VmRSS:\s+(\d+)/.exec(ss);
    var tm = /Threads:\s+(\d+)/.exec(ss);
    if (rm) next.rss = +rm[1];
    if (tm) next.threads = +tm[1];
  }

  // Battery, network (TrafficStats on Android), disk usage + our own I/O.
  next.bat = stats.battery(env);
  if (sh && sh.battery) {
    for (var bk in sh.battery) if (next.bat[bk] == null) next.bat[bk] = sh.battery[bk];
    next.bat.tempC = sh.battery.tempC;
  }
  if (next.bat.currentMa != null) push(hist.bat, next.bat.currentMa);
  var dts = last ? (t - last.t) / 1000 : 0;
  var nb = stats.netBytes(env) || (sh && sh.net) || null;
  if (nb) {
    raw.net = nb;
    if (last && last.net && dts > 0) {
      next.rx = Math.max(0, (nb.rx - last.net.rx) / dts);
      next.tx = Math.max(0, (nb.tx - last.net.tx) / dts);
      push(hist.net, next.rx + next.tx);
    }
  }
  next.disk = stats.disk(env);
  var io = readText(env, '/proc/self/io');
  if (sh && sh.diskBytes != null) {
    // System-wide disk I/O from /proc/diskstats beats our own process's.
    raw.io = sh.diskBytes;
    next.ioAll = true;
    if (last && last.ioAll && last.io != null && dts > 0) {
      next.io = Math.max(0, (raw.io - last.io) / dts);
      push(hist.io, next.io);
    }
    raw.ioAll = true;
  } else if (io) {
    var rb = /read_bytes:\s+(\d+)/.exec(io), wb = /write_bytes:\s+(\d+)/.exec(io);
    raw.io = (rb ? +rb[1] : 0) + (wb ? +wb[1] : 0);
    if (last && last.io != null && dts > 0) {
      next.io = Math.max(0, (raw.io - last.io) / dts);
      push(hist.io, next.io);
    }
  }

  // Shell-only: temperatures, load average, top processes.
  if (sh && sh.thermal && sh.thermal.length) {
    var hot = sh.thermal.filter(function(z) { return /cpu|soc|tsens|ap|cluster|big|little/i.test(z.type); });
    if (!hot.length) hot = sh.thermal;
    next.tempC = Math.max.apply(null, hot.map(function(z) { return z.c; }));
    push(hist.temp, next.tempC);
  }
  if (sh && sh.load) { next.load = sh.load; push(hist.load, sh.load[0]); }
  if (sh && sh.top) next.top = sh.top;

  if (next.cpu != null) push(hist.cpu, next.cpu);
  if (next.mem != null) push(hist.mem, next.mem);
  if (next.app != null) push(hist.app, next.app);
  last = raw;
  cur = next;
  samples++;
}

// ---- drawing --------------------------------------------------------------

function pct(v) { return Math.round(v * 100) + '%'; }
function gb(bytes) { return (bytes / 1073741824).toFixed(1); }
function rate(bps) {
  if (bps < 1024) return Math.round(bps) + ' B/s';
  if (bps < 1048576) return +(bps / 1024).toFixed(bps < 10240 ? 1 : 0) + ' KB/s';
  return +(bps / 1048576).toFixed(1) + ' MB/s';
}
// Axis top for an autoscaled series: 1, 2 or 5 x 10^n above the visible peak,
// rounded in the unit it is shown in (KB/s, MB/s for byte rates).
function niceMax(series, bytes) {
  var m = 0;
  for (var i = 0; i < series.v.length; i++) if (series.v[i] > m) m = series.v[i];
  if (m <= 0) return bytes ? 1024 : 1;
  var unit = !bytes || m < 1024 ? 1 : m < 1048576 ? 1024 : 1048576;
  m /= unit;
  var p = Math.pow(10, Math.floor(Math.log(m) / Math.LN10));
  return unit * (m <= p ? p : m <= 2 * p ? 2 * p : m <= 5 * p ? 5 * p : 10 * p);
}

// Sweep area graph (see push): fills left to right, then wraps. Black frame and line
// carry the data; the light fill and the 50% dash are decoration only.
// opts: missing (no reading yet / at all), none (message for that), scale
// (unit: autoscale the axis instead of 0..1), caption (after the axis label).
function graph(ctx, env, x, y, w, h, data, opts) {
  opts = opts || {};
  var max = opts.scale ? niceMax(data, opts.scale === 'B/s') : 1;
  var top = !opts.scale ? '100%' : opts.scale === 'B/s' ? rate(max) :
    max + (opts.scale === '°C' ? '°C' : opts.scale === 'load' ? '' : ' ' + opts.scale);
  if (opts.caption) top += '  ·  ' + opts.caption;
  var lw = uiLine(env, 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(lw);
  ctx.strokeRect(x, y, w, h);

  var ix = x + lw, iy = y + lw, iw = w - lw * 2, ih = h - lw * 2;
  ctx.setColor('#BBBBBB');
  ctx.setLineWidth(1);
  ctx.setLineDash([4, 6]);
  ctx.drawLine(ix, iy + Math.floor(ih / 2), ix + iw, iy + Math.floor(ih / 2));
  ctx.setLineDash([]);

  if (opts.missing && data.n < 2) {
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    var msg = samples < 2 ? 'Sampling...' : (opts.none || 'Not readable on this device');
    var mw = ctx.measureText(msg).width;
    ctx.fillText(msg, x + Math.floor((w - mw) / 2), y + Math.floor((h - FONT.small) / 2));
    ctx.setLineWidth(1);
    return;
  }
  // Runs of filled slots; the gap ahead of the head splits the wrapped line.
  var step = iw / (CAP - 1);
  var runs = [], run = [];
  for (var i = 0; i < CAP; i++) {
    var v = data.v[i];
    if (v == null) { if (run.length) runs.push(run); run = []; continue; }
    run.push(Math.round(ix + i * step), Math.round(iy + ih - clamp(v / max, 0, 1) * ih));
  }
  if (run.length) runs.push(run);

  runs.forEach(function(pts) {
    if (pts.length < 4) return;
    var poly = pts.slice();
    poly.push(pts[pts.length - 2], iy + ih, pts[0], iy + ih);
    ctx.setColor('#DDDDDD');
    ctx.fillPolygon(poly);
  });
  ctx.setColor('#000000');
  ctx.setLineWidth(uiLine(env, 3));
  ctx.setLineJoin('round');
  runs.forEach(function(pts) {
    if (pts.length >= 4) ctx.strokePolyline(pts, false);
    else ctx.fillRect(pts[0] - 1, pts[1] - 1, 3, 3);
  });
  ctx.setLineWidth(1);
  ctx.setFont(FONT.tiny);
  ctx.fillText(top, ix + GAP / 2, iy + GAP / 2);
}

// Top processes from the shell helper's `top`, one row each, in a frame the
// size of a graph so the page keeps its rhythm.
function topList(ctx, env, x, y, w, h, rows, need) {
  var lw = uiLine(env, 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(lw);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineWidth(1);
  ctx.setFont(FONT.small);
  if (!rows || !rows.length) {
    var msg = rows ? 'Nothing running' : need;
    var mw = ctx.measureText(msg).width;
    ctx.fillText(msg, x + Math.floor((w - mw) / 2), y + Math.floor((h - FONT.small) / 2));
    return;
  }
  var rowH = Math.floor((h - GAP * 2) / Math.max(rows.length, 5));
  var colCpu = 64, colRes = 72;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var ry = y + GAP + i * rowH + Math.floor((rowH - FONT.small) / 2);
    if (ry + FONT.small > y + h - GAP) break;
    var name = r.name.charAt(0) === '[' ? r.name : r.name.replace(/^.*\//, '');   // keep [kworker/..]
    ctx.fillText(name, x + GAP * 2, ry, w - colCpu - colRes - GAP * 5);
    rightText(ctx, r.res, ry, x + w - colCpu - GAP * 2);
    rightText(ctx, r.cpu.toFixed(1) + '%', ry, x + w - GAP * 2);
  }
}

// One column per core, filled to its load, numbered underneath.
function coreBars(ctx, env, x, y, w, h, cores) {
  var n = cores.length;
  var labelH = FONT.tiny + 2;
  var bh = h - labelH;
  var gap = Math.max(4, Math.floor(GAP / 2));
  var bw = Math.floor((w - gap * (n - 1)) / n);
  var lw = uiLine(env, 2);
  ctx.setFont(FONT.tiny);
  for (var i = 0; i < n; i++) {
    var c = cores[i];
    var bx = x + i * (bw + gap);
    ctx.setColor('#000000');
    ctx.setLineWidth(lw);
    ctx.strokeRect(bx, y, bw, bh);
    if (c.busy != null) {
      var fh = Math.round(c.busy * (bh - lw * 2));
      ctx.fillRect(bx + lw, y + bh - lw - fh, bw - lw * 2, fh);
    }
    var label = String(c.id);
    var lm = ctx.measureText(label).width;
    ctx.fillText(label, bx + Math.floor((bw - lm) / 2), y + bh + 2);
  }
  ctx.setLineWidth(1);
}
