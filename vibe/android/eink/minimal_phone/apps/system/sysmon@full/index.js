// Live resource monitor as sweep graphs, three pages: CPU / memory / Berrry's
// own process; battery / network / disk; temperature / load / top processes.
// The third page and exact CPU need scripts/adb-self.sh sysmon: a helper
// running as the adb shell user that dumps what the app cannot read.
// Android sandboxes most of /proc (stat, loadavg, net/dev and thermal are
// SELinux-denied for apps), so CPU load comes from what an app may read:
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
    initState(env, { interval: 2000, page: 0, layout: 'rows', detail: null });
    sample(env);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var inp = env.input || {}, hit = inp.hit, s = env.state;
      if (s.detail && backPressed(env)) { s.detail = null; return claimed(); }
      if (hit && hit.indexOf('m:') === 0) { s.detail = hit.slice(2); return true; }
      if (s.layout === 'pages' && !s.detail) {
        var page = s.page || 0, before = page;
        // A fling is a swipe; the slower e-ink stroke only reports a drag end
        // (app.pick's rule). One finger, one page.
        var step = 0, dr = inp.drag;
        if (inp.swipe && inp.swipe.active) step = inp.swipe.dir === 'left' ? 1 : inp.swipe.dir === 'right' ? -1 : 0;
        else if (dr && dr.ended) {
          var dx = (dr.x || 0) - (dr.startX || 0), dy = (dr.y || 0) - (dr.startY || 0);
          if (Math.abs(dx) >= Math.max(72, Math.round(env.w * 0.16)) && Math.abs(dx) > Math.abs(dy) * 1.15)
            step = dx < 0 ? 1 : -1;
        }
        if (step && !gestureSpent(env)) { spendGesture(env); page += step; }
        if (inp.key === 'ArrowRight' || hit === '_page_next') page++;
        if (inp.key === 'ArrowLeft' || hit === '_page_prev') page--;
        page = clamp(page, 0, PAGES - 1);
        if (page !== before) { s.page = page; return true; }
      }
      if (hit === 'rate') {
        var i = INTERVALS.indexOf(s.interval);
        s.interval = INTERVALS[(i + 1) % INTERVALS.length];
        env.cancelTimers();
        env.timer(s.interval);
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
    draw(ctx, env, { hist: hist, cur: cur || {} }, env.state.layout, env.state.detail);
  },

  destroy(env) {
    env.cancelTimers();
  },

  // Layout previews for app.pick (dev/sysmon_{a,b,c}@full): the real drawing
  // code over a synthetic history, so a preview never touches live state.
  // It registers no hit zones: a preview inside app.pick that owned the zone
  // under the finger would swallow the swipe meant for the picker.
  _preview: function(ctx, env, layout, detail) {
    var penv = Object.create(env);
    penv.hitZone = function() {};
    draw(ctx, penv, demoData(), layout, detail);
  }
};

// ---- views ----------------------------------------------------------------

var NEED_SHELL = 'needs shell helper';

// The metrics every overview shows, in order: label, the big number, a
// secondary line, and which series/scale the graph uses.
function metrics(d) {
  var c = d.cur, b = c.bat || {};
  function dash(v, f) { return v == null ? '–' : f(v); }
  return [
    { key: 'cpu', label: 'CPU', series: d.hist.cpu, opts: {},
      value: dash(c.cpu, pct),
      sub: c.ghz ? c.ghz.toFixed(1) + ' GHz' + (c.src === 'cpuidle' ? ' · est.' : '') : '' },
    { key: 'mem', label: 'Memory', series: d.hist.mem, opts: {},
      value: dash(c.mem, pct),
      sub: c.memTotal ? gb(c.memUsed * 1024) + ' / ' + gb(c.memTotal * 1024) + ' GB' : '' },
    { key: 'bat', label: 'Battery', series: d.hist.bat, opts: { scale: 'mA' },
      value: b.level != null ? b.level + '%' : '–',
      sub: [b.currentMa != null ? Math.round(b.currentMa) + ' mA' : '',
            b.charging ? 'charging' : ''].filter(Boolean).join(' · ') },
    { key: 'net', label: 'Network', series: d.hist.net, opts: { scale: 'B/s' },
      value: c.rx == null ? '–' : rate(c.rx + c.tx),
      sub: c.rx == null ? '' : '↓ ' + rate(c.rx) + '  ↑ ' + rate(c.tx) },
    { key: 'temp', label: 'Temp', series: d.hist.temp, opts: { scale: '°C' },
      value: dash(c.tempC, function(v) { return Math.round(v) + '°C'; }),
      sub: c.tempC == null ? NEED_SHELL : b.tempC != null ? 'battery ' + Math.round(b.tempC) + '°C' : '' },
    { key: 'load', label: 'Load', series: d.hist.load, opts: { scale: 'load' },
      value: c.load ? c.load[0].toFixed(1) : '–',
      sub: c.load ? c.load[1].toFixed(1) + ' · ' + c.load[2].toFixed(1) : NEED_SHELL },
    { key: 'app', label: 'Berrry', series: d.hist.app, opts: {},
      value: dash(c.app, pct),
      sub: c.rss ? Math.round(c.rss / 1024) + ' MB' + (c.threads ? ' · ' + c.threads + ' thr' : '') : '' },
    { key: 'io', label: 'Disk', series: d.hist.io, opts: { scale: 'B/s' },
      value: c.io == null ? '–' : rate(c.io),
      sub: c.disk ? gb(c.disk.total - c.disk.free) + ' / ' + gb(c.disk.total) + ' GB' : '' }
  ];
}

function draw(ctx, env, d, layout, detail) {
  ctx.clear('#FFFFFF');
  var ms = metrics(d);
  var m = null;
  for (var i = 0; i < ms.length; i++) if (ms[i].key === detail) m = ms[i];
  var iv = env.state.interval || 2000;
  var actions = [{ label: 'Clear', id: 'clear' },
    { label: (iv / 1000) + 's · ' + Math.round(CAP * iv / 60000) + 'm', id: 'rate' }];
  var y0 = drawHeader(ctx, env, m ? m.label : 'Monitor', { actions: actions }) + GAP;
  var box = { x: PAD, y: y0, w: env.w - PAD * 2, h: env.h - y0 - PAD };
  if (m) drawDetail(ctx, env, d, m, box);
  else if (layout === 'tiles') drawTiles(ctx, env, ms, box);
  else if (layout === 'pages') drawPages(ctx, env, d, ms, box);
  else drawRows(ctx, env, ms, box);
}

// Big number, then the secondary line under it, left-aligned at x.
// Heights are measured, never taken from the size numbers: setFont scales
// text by the host's DPI (x1.31 on the MP01), so FONT.label is not the
// height of a FONT.label line.
function fontH(ctx, size, weight) { ctx.setFont(size, weight); return textHeight(ctx); }
var LINE_GAP = 3;

function blockH(ctx, size, withLabel, withSub) {
  return (withLabel ? fontH(ctx, FONT.label, 'bold') + LINE_GAP : 0) + fontH(ctx, size, 'bold') +
    (withSub ? LINE_GAP + fontH(ctx, FONT.small) : 0);
}

// Largest number size (max..FONT.body) whose block fits in avail; the sub
// line goes when even the smallest does not.
function fitBlock(ctx, m, avail, max, withLabel) {
  for (var sz = max; sz >= FONT.body; sz--) {
    if (blockH(ctx, sz, withLabel, !!m.sub) <= avail) return { size: sz, sub: !!m.sub };
  }
  return { size: FONT.body, sub: false };
}

// inline: the sub line sits right of the number, bottom-aligned, instead of
// under it (two lines instead of three for the dense overviews).
function bigValue(ctx, env, m, x, y, w, size, noLabel, noSub, inline) {
  if (!noLabel) {
    drawCaps(ctx, env, m.label, x, y);
    y += fontH(ctx, FONT.label, 'bold') + LINE_GAP;
  }
  ctx.setColor('#000000');
  var bh = fontH(ctx, size, 'bold');
  ctx.fillText(m.value, x, y, w);
  if (inline) {
    var vw = ctx.measureText(m.value).width;
    if (m.sub && w - vw - GAP * 2 > 40) {
      var ih = fontH(ctx, FONT.small);
      ctx.fillText(m.sub, x + vw + GAP * 2, y + bh - ih, w - vw - GAP * 2);
    }
    return y + bh;
  }
  y += bh;
  if (m.sub && !noSub) {
    y += LINE_GAP;
    var sh = fontH(ctx, FONT.small);
    ctx.fillText(m.sub, x, y, w);
    y += sh;
  }
  return y;
}

// A: one row per metric, number left, sparkline right; tap for detail.
function drawRows(ctx, env, ms, b) {
  var rowH = Math.floor(b.h / ms.length);
  var colW = Math.floor(b.w * 0.5);
  var maxBig = Math.round(FONT.title * 1.4);
  for (var i = 0; i < ms.length; i++) {
    var m = ms[i], y = b.y + i * rowH;
    var avail = rowH - RULE - GAP;
    var fit = fitBlock(ctx, { sub: '' }, avail, maxBig, true);
    var block = blockH(ctx, fit.size, true, false);
    bigValue(ctx, env, m, b.x, y + Math.floor((rowH - RULE - block) / 2), colW - GAP * 2, fit.size,
             false, false, true);
    var gx = b.x + colW, gw = b.w - colW;
    // The row rule doubles as the sparkline's baseline: no second line above it.
    var o = mini(m); o.noBase = true;
    graph(ctx, env, gx, y + GAP, gw, rowH - GAP - RULE, m.series, o);
    if (i < ms.length - 1) drawRule(ctx, env, y + rowH - RULE, { x: b.x, w: b.w });
    env.hitZone(b.x, y, b.w, rowH, 'm:' + m.key);
  }
}

// B: a 2-column grid of tiles; number on top, graph filling the rest.
function drawTiles(ctx, env, ms, b) {
  var cols = 2, rows = Math.ceil(ms.length / cols), gap = GAP * 2;
  var tw = Math.floor((b.w - gap) / cols), th = Math.floor((b.h - gap * (rows - 1)) / rows);
  for (var i = 0; i < ms.length; i++) {
    var m = ms[i];
    var x = b.x + (i % cols) * (tw + gap), y = b.y + Math.floor(i / cols) * (th + gap);
    ctx.setColor('#000000');
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(x, y, tw, th);
    ctx.setLineWidth(1);
    // The text may take up to 55% of the tile; the graph keeps the rest.
    var fit = fitBlock(ctx, { sub: '' }, Math.floor(th * 0.5) - GAP * 1.5, Math.round(FONT.title * 1.4), true);
    var ty = bigValue(ctx, env, m, x + GAP * 1.5, y + GAP * 1.5, tw - GAP * 3, fit.size, false, false, true);
    graph(ctx, env, x + GAP, ty + GAP / 2, tw - GAP * 2, y + th - GAP - ty - GAP / 2, m.series, mini(m));
    env.hitZone(x, y, tw, th, 'm:' + m.key);
  }
}

// C: three pages of three framed graphs, each under its big number.
var PAGE_KEYS = [['cpu', 'mem', 'app'], ['bat', 'net', 'io'], ['temp', 'load', 'top']];
function drawPages(ctx, env, d, ms, b) {
  var page = clamp(env.state.page || 0, 0, PAGES - 1);
  var pagerH = uiCompactPagerHeight(env);
  var slotH = Math.floor((b.h - pagerH) / 3);
  var big = clamp(Math.floor(slotH * 0.16), FONT.body, Math.round(FONT.title * 1.2));
  PAGE_KEYS[page].forEach(function(k, i) {
    var y = b.y + i * slotH;
    if (k === 'top') {
      drawCaps(ctx, env, 'Top processes', b.x, y);
      var lh = fontH(ctx, FONT.label, 'bold') + GAP;
      topList(ctx, env, b.x, y + lh, b.w, slotH - lh - GAP * 2, d.cur.top, NEED_SHELL);
      return;
    }
    var m = ms.filter(function(x) { return x.key === k; })[0];
    // Number and sub-line share one band: value left, sub right of it.
    drawCaps(ctx, env, m.label, b.x, y);
    var vy = y + fontH(ctx, FONT.label, 'bold') + LINE_GAP;
    var bh = fontH(ctx, big, 'bold');
    ctx.setColor('#000000');
    ctx.fillText(m.value, b.x, vy);
    var vw = ctx.measureText(m.value).width;
    var sh = fontH(ctx, FONT.small);
    ctx.fillText(m.sub, b.x + vw + GAP * 2, vy + bh - sh, b.w - vw - GAP * 2);
    var gy = vy + bh + GAP;
    graph(ctx, env, b.x, gy, b.w, y + slotH - GAP * 2 - gy, m.series, m.opts);
  });
  drawPageIndicator(ctx, env, page, PAGES, b.x, env.h - GAP - pagerH, b.w, pagerH);
}

// Detail: big number, a tall graph, then what else that metric has.
function drawDetail(ctx, env, d, m, b) {
  var c = d.cur;
  var big = Math.round(FONT.title * 1.8);
  var y = bigValue(ctx, env, m, b.x, b.y, b.w, big, true) + GAP * 2;   // header has the name
  var gh = Math.floor(b.h * 0.42);
  graph(ctx, env, b.x, y, b.w, gh, m.series, m.opts);
  y += gh + GAP * 3;
  var rest = b.y + b.h - y;
  if (m.key === 'cpu') {
    if (c.cores && c.cores.length) {
      coreBars(ctx, env, b.x, y, b.w, 56, c.cores);
      y += 56 + GAP * 3;
      rest = b.y + b.h - y;
    }
    drawCaps(ctx, env, 'Top processes', b.x, y);
    var lh = fontH(ctx, FONT.label, 'bold') + GAP;
    topList(ctx, env, b.x, y + lh, b.w, rest - lh, c.top, NEED_SHELL);
  } else if (m.key === 'temp' && c.sensors) {
    statRows(ctx, env, b.x, y, b.w, c.sensors.map(function(z) { return [z.type, z.c.toFixed(1) + '°C']; }));
  } else {
    var bt = c.bat || {};
    var rows = {
      mem: [['Used', m.sub], ['Berrry', c.rss ? Math.round(c.rss / 1024) + ' MB' : '–']],
      bat: [['Level', m.value], ['Current', bt.currentMa != null ? Math.round(bt.currentMa) + ' mA' : '–'],
            ['Status', bt.charging == null ? '–' : bt.charging ? 'Charging' : 'On battery'],
            ['Temperature', bt.tempC != null ? bt.tempC.toFixed(1) + '°C' : '–']],
      net: [['Down', c.rx == null ? '–' : rate(c.rx)], ['Up', c.tx == null ? '–' : rate(c.tx)]],
      load: c.load ? [['1 min', c.load[0].toFixed(2)], ['5 min', c.load[1].toFixed(2)], ['15 min', c.load[2].toFixed(2)]] : [],
      app: [['CPU', m.value], ['Memory', c.rss ? Math.round(c.rss / 1024) + ' MB' : '–'], ['Threads', c.threads || '–']],
      io: [['Rate', m.value + (c.ioAll ? ' (all disks)' : ' (Berrry)')], ['Storage', m.sub || '–']]
    }[m.key] || [];
    statRows(ctx, env, b.x, y, b.w, rows);
  }
}

function statRows(ctx, env, x, y, w, rows) {
  var rh = fontH(ctx, FONT.body) + GAP * 2;
  ctx.setColor('#000000');
  rows.forEach(function(r, i) {
    ctx.setFont(FONT.small);
    ctx.fillText(String(r[0]), x, y + i * rh + 2);
    ctx.setFont(FONT.body);
    rAlign(ctx, String(r[1]), x + w, y + i * rh);
  });
}

function mini(m) {
  var o = {};
  for (var k in m.opts) o[k] = m.opts[k];
  o.mini = true;
  return o;
}

// Synthetic history for the layout previews.
function demoData() {
  var h = newHist();
  for (var q = 0; q < 150; q++) {
    push(h.cpu, 0.25 + 0.2 * Math.sin(q / 6) + (q % 17 === 0 ? 0.35 : 0));
    push(h.mem, 0.44 + q * 0.0004);
    push(h.bat, 450 + 250 * Math.abs(Math.sin(q / 9)));
    push(h.net, q % 23 < 3 ? 380000 : 20000 + 15000 * Math.sin(q / 4));
    push(h.temp, 40 + 3 * Math.sin(q / 15));
    push(h.load, 12 + 2 * Math.sin(q / 20));
    push(h.app, q % 11 < 2 ? 0.12 : 0.02);
    push(h.io, q % 31 < 2 ? 2.4e6 : 40000);
  }
  var cores = [];
  for (var i = 0; i < 8; i++) cores.push({ id: i, busy: [0.5, 0.3, 0.2, 0.25, 0.15, 0.1, 0.4, 0.8][i] });
  return { hist: h, cur: {
    cpu: 0.31, ghz: 1.9, src: 'shell', cores: cores, mem: 0.45, memUsed: 2.5 * 1048576, memTotal: 5.6 * 1048576,
    app: 0.02, rss: 184320, threads: 41, rx: 12800, tx: 3100, io: 40000, ioAll: false,
    disk: { total: 116.8e9, free: 72.4e9 }, tempC: 41, load: [13.3, 12.9, 12.8],
    bat: { level: 89, currentMa: 640, charging: false, tempC: 29 },
    sensors: [{ type: 'CPU', c: 41.1 }, { type: 'GPU', c: 41.0 }, { type: 'BATTERY', c: 29 }, { type: 'SKIN', c: 36.7 }],
    top: [{ cpu: 7, res: '6.8M', name: 'composer@2.3-service' }, { cpu: 5, res: '333M', name: 'com.google.android.gms' },
          { cpu: 3, res: '241M', name: 'com.android.systemui' }, { cpu: 2, res: '184M', name: 'com.vibe.os' }]
  } };
}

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
    next.sensors = sh.thermal;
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
function gb(bytes) { var g = bytes / 1073741824; return g >= 10 ? String(Math.round(g)) : g.toFixed(1); }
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
  var ix = x + lw, iy = y + lw, iw = w - lw * 2, ih = h - lw * 2;
  if (opts.mini) {
    // Sparkline: no frame, no axis text; a baseline rule anchors it.
    if (!opts.noBase) ctx.fillRect(x, y + h - lw, w, lw);
    ix = x; iw = w; iy = y; ih = opts.noBase ? h : h - lw;
  } else {
    ctx.strokeRect(x, y, w, h);
    ctx.setColor('#BBBBBB');
    ctx.setLineWidth(1);
    ctx.setLineDash([4, 6]);
    ctx.drawLine(ix, iy + Math.floor(ih / 2), ix + iw, iy + Math.floor(ih / 2));
    ctx.setLineDash([]);
    // Headroom for the axis label: a peak at the top never runs under it.
    var band = fontH(ctx, FONT.tiny) + GAP;
    iy += band; ih -= band;
  }

  if (opts.mini && data.n < 2) { ctx.setLineWidth(1); return; }
  if (opts.missing && data.n < 2) {
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    var msg = samples < 2 ? 'Sampling...' : (opts.none || 'Not readable on this device');
    var mw = ctx.measureText(msg).width;
    ctx.fillText(msg, x + Math.floor((w - mw) / 2), midTextY(ctx, y, h));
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
  if (opts.mini) return;
  ctx.setFont(FONT.tiny);
  ctx.fillText(top, ix + GAP / 2, y + lw + GAP / 2);
}

function rAlign(ctx, text, right, y) {
  ctx.fillText(text, right - ctx.measureText(text).width, y);
}

// Top processes from the shell helper's `top`, one row each, in a frame the
// size of a graph so the page keeps its rhythm.
// Display name for a top row: userspace only (kernel threads, [kworker/..]
// with no memory, are noise here), HAL services without their package and
// version (android.hardware.graphics.composer@2.3-service -> graphics.composer).
function procName(name) {
  return name.replace(/^.*\//, '')
    .replace(/^(vendor\.[a-z0-9]+\.)?(android\.)?hardware\./, '')
    .replace(/@[\d.]+(-service)?$/, '');
}

function topList(ctx, env, x, y, w, h, rows, need) {
  var lw = uiLine(env, 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(lw);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineWidth(1);
  ctx.setFont(FONT.small);
  var procs = (rows || []).filter(function(r) { return r.name.charAt(0) !== '[' && r.res !== '0'; });
  if (!procs.length) {
    var msg = rows ? 'Nothing busy' : need;
    var mw = ctx.measureText(msg).width;
    ctx.fillText(msg, x + Math.floor((w - mw) / 2), midTextY(ctx, y, h));
    return;
  }
  var th = textHeight(ctx);
  var rowH = th + GAP * 2;
  var colCpu = Math.ceil(ctx.measureText('100.0%').width) + GAP * 2;
  var colRes = Math.ceil(ctx.measureText('9999M').width) + GAP * 2;
  var right = x + w - GAP * 2;
  // Column captions in the tiny face, then as many rows as fit.
  var ty = y + GAP;
  var tinyH = fontH(ctx, FONT.tiny);   // also leaves the tiny face set
  rAlign(ctx, 'MEM', right - colCpu, ty);
  rAlign(ctx, 'CPU', right, ty);
  ctx.setFont(FONT.small);
  var top = ty + tinyH + GAP / 2;
  var fit = Math.max(1, Math.floor((y + h - GAP - top) / rowH));
  for (var i = 0; i < procs.length && i < fit; i++) {
    var r = procs[i];
    var ry = top + i * rowH + Math.floor((rowH - th) / 2);
    ctx.fillText(procName(r.name), x + GAP * 2, ry, w - colCpu - colRes - GAP * 3);
    rAlign(ctx, r.res, right - colCpu, ry);
    rAlign(ctx, r.cpu.toFixed(1) + '%', right, ry);
  }
}

// One column per core, filled to its load, numbered underneath.
function coreBars(ctx, env, x, y, w, h, cores) {
  var n = cores.length;
  var labelH = fontH(ctx, FONT.tiny) + 2;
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
