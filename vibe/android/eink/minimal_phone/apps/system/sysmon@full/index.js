// Live resource monitor: CPU, memory and Berrry's own process, as rolling
// graphs. Android sandboxes most of /proc (stat, loadavg, net/dev and thermal
// are SELinux-denied for apps), so CPU load comes from what an app may read:
// /proc/stat where it is open (Kindle, root hosts), otherwise per-core cpuidle
// residency. /proc files report size 0, so they go through readHead, not
// readAbs (which sizes the read from the file length and gets nothing).
var INTERVALS = [1000, 2000, 5000];
var CAP = 120;                          // slots per graph
var SWEEP_GAP = 3;                      // blank slots ahead of the write head
var CPU_DIR = '/sys/devices/system/cpu';

var hist = newHist();
var last = null;                        // previous raw counters
var cur = null;                         // latest derived values
var probe = null;                       // per-core paths, found once
var samples = 0;

module.exports = {
  name: 'app.sysmon',
  params: {},

  init(env) {
    initState(env, { interval: 2000 });
    sample(env);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function(ev) {
      if (ev.hit === 'rate') {
        var i = INTERVALS.indexOf(env.state.interval);
        env.state.interval = INTERVALS[(i + 1) % INTERVALS.length];
        env.cancelTimers();
        env.timer(env.state.interval);
        return true;
      }
      if (ev.hit === 'clear') {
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
    var rate = (env.state.interval / 1000) + 's';
    var y0 = drawHeader(ctx, env, 'Monitor', { actions: [{ label: rate, id: 'rate' }] }) + GAP;

    var labelH = FONT.label + GAP;
    var footH = FONT.small + GAP;
    var cores = cur && cur.cores ? cur.cores : [];
    var coreH = cores.length ? uiSize(56, env, { min: 48, max: 96 }) : 0;
    var gapH = GAP * 2;
    var avail = env.h - y0 - PAD - footH - labelH * 3 - coreH - gapH * 2;
    var gh = Math.max(60, Math.floor(avail / 3));
    var x = PAD, w = env.w - PAD * 2;
    var c = cur || {};
    var y = y0;

    sectionLabel(ctx, env, 'CPU', y, { right: c.cpu == null ? '' :
      pct(c.cpu) + (c.ghz ? '  ·  ' + c.ghz.toFixed(1) + ' GHz' : '') });
    y += labelH;
    graph(ctx, env, x, y, w, gh, hist.cpu, c.cpu == null);
    y += gh;
    if (coreH) { coreBars(ctx, env, x, y + GAP, w, coreH - GAP, cores); y += coreH; }
    y += gapH;

    sectionLabel(ctx, env, 'Memory', y, { right: c.memTotal ? gb(c.memUsed) + ' of ' +
      gb(c.memTotal) + ' GB  ·  ' + pct(c.mem) : '' });
    y += labelH;
    graph(ctx, env, x, y, w, gh, hist.mem, c.mem == null);
    y += gh + gapH;

    sectionLabel(ctx, env, 'Berrry process', y, { right: c.app == null ? '' :
      pct(c.app) + (c.rss ? '  ·  ' + Math.round(c.rss / 1024) + ' MB' : '') +
      (c.threads ? '  ·  ' + c.threads + ' thr' : '') });
    y += labelH;
    graph(ctx, env, x, y, w, gh, hist.app, c.app == null);
    y += gh;

    // Footer: window span, battery, and a tap target to reset the history.
    var span = Math.round(CAP * env.state.interval / 60000);
    var bat = batteryLevel(env);
    var foot = 'Last ' + span + ' min' + (c.src ? '  ·  ' + c.src : '') +
      (bat != null ? '  ·  Battery ' + bat + '%' : '');
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    var fy = env.h - PAD - FONT.small;
    ctx.fillText(foot, PAD, fy, w - 80);
    var clr = 'Clear';
    var cw = ctx.measureText(clr).width;
    ctx.fillText(clr, env.w - PAD - cw, fy);
    env.hitZone(env.w - PAD - cw - GAP * 2, fy - GAP * 2, cw + GAP * 2 + PAD, FONT.small + GAP * 4, 'clear');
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
  return { cpu: { v: [], n: 0 }, mem: { v: [], n: 0 }, app: { v: [], n: 0 } };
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

// /proc/stat: aggregate + per-core jiffies. null when SELinux denies it.
function readProcStat(env) {
  var s = readText(env, '/proc/stat');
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
  var ps = readProcStat(env);
  if (ps) {
    raw.stat = ps;
    next.src = '/proc/stat';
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

  if (next.cpu != null) push(hist.cpu, next.cpu);
  if (next.mem != null) push(hist.mem, next.mem);
  if (next.app != null) push(hist.app, next.app);
  last = raw;
  cur = next;
  samples++;
}

// ---- drawing --------------------------------------------------------------

function pct(v) { return Math.round(v * 100) + '%'; }
function gb(kb) { return (kb / 1048576).toFixed(1); }

// Sweep area graph (see push): fills left to right, then wraps. Black frame and line
// carry the data; the light fill and the 50% dash are decoration only.
function graph(ctx, env, x, y, w, h, data, missing) {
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

  if (missing && data.n < 2) {
    ctx.setFont(FONT.small);
    var msg = samples < 2 ? 'Sampling...' : 'Not readable on this device';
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
    run.push(Math.round(ix + i * step), Math.round(iy + ih - clamp(v, 0, 1) * ih));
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
  ctx.fillText('100', ix + GAP / 2, iy + GAP / 2);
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
