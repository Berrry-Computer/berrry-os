// Risk layer for app.map (design: docs/safe-routing.md, deck
// data/ui/safe-map/pages.json). Cells of a global lat/lon grid scored 0-9
// from incidents only: walking = violent crime + open-air drug use, driving =
// carjacking, robbery at stops, car break-ins. Built by scripts/build-risk.mjs
// into data/summary/<city>__risk/risk.json; the user's own marks (avoid / ok)
// live in data/risk/marks.json and win over the data.
//
//   cellAt(env, lat, lon)            -> {key, i, j, cell} or null
//   score(env, key, mode, night)     -> 0-9 (marks applied)
//   why(env, key, mode)              -> "4 assaults, 9 needle reports / 90 days"
//   isNight(ms)                      -> 20:00-06:00 local
//   routeScore(env, route, mode, night) -> {cost (s), hot, risk}
//   excludes(env, from, to, mode, night) -> Valhalla exclude_polygons
//   cellsIn(env, bbox, mode, night, min) -> [{i, j, s}] for drawing
//   mark(env, key, 'avoid'|'ok'|null), markOf(env, key)
//   version(env)                     -> changes when data or marks change
//   hasData(env), covers(env, lat, lon)

var MARKS = 'risk/marks.json';
var CAUTION = 5, AVOID = 8, EXCLUDE = 9;
// Seconds of extra travel time one "risk unit" is worth (see routeScore).
var K = { walk: [3, 6], bike: [2, 4], car: [1.5, 2] };   // [day, night]

var _sets = null;      // loaded risk.json files
var _marks = null, _marksRev = 0;

function load(env) {
  if (_sets) return _sets;
  _sets = [];
  var dirs = (env.fs && env.fs.readDir && env.fs.readDir('summary')) || [];
  for (var i = 0; i < dirs.length; i++) {
    if (!/__risk$/.test(dirs[i])) continue;
    var raw = env.fs.read('summary/' + dirs[i] + '/risk.json');
    if (!raw) continue;
    try {
      var r = JSON.parse(raw);
      if (r && r.cells && r.cell && r.bbox) _sets.push(r);
    } catch (e) { env.log('risk: bad ' + dirs[i] + ': ' + e); }
  }
  return _sets;
}

function marks(env) {
  if (_marks) return _marks;
  var raw = env.fs && env.fs.read && env.fs.read(MARKS);
  try { _marks = raw ? JSON.parse(raw) || {} : {}; } catch (e) { _marks = {}; }
  return _marks;
}

// The data set covering a point (first match), or null.
function setFor(env, lat, lon) {
  var sets = load(env);
  for (var i = 0; i < sets.length; i++) {
    var b = sets[i].bbox;
    if (lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon) return sets[i];
  }
  return null;
}

// One grid for every city (the builder uses the same steps); falls back to
// the default when no data is loaded so marks still work.
function grid(env) {
  var sets = load(env);
  return sets.length ? sets[0].cell : { dLat: 0.0014, dLon: 0.0018 };
}

function keyAt(env, lat, lon) {
  var g = grid(env), i = Math.floor(lat / g.dLat), j = Math.floor(lon / g.dLon);
  return { key: i + ',' + j, i: i, j: j };
}

function cellAt(env, lat, lon) {
  var k = keyAt(env, lat, lon), set = setFor(env, lat, lon);
  k.cell = set ? set.cells[k.key] || null : null;
  return k;
}

function field(mode) { return mode === 'car' ? 'd' : 'w'; }

function rawScore(env, key, mode, night) {
  var sets = load(env);
  for (var i = 0; i < sets.length; i++) {
    var c = sets[i].cells[key];
    if (c) { var v = c[field(mode)]; return v ? v[night ? 1 : 0] || 0 : 0; }
  }
  return 0;
}

function score(env, key, mode, night) {
  var m = marks(env)[key];
  if (m === 'ok') return 0;
  if (m === 'avoid') return 9;
  return rawScore(env, key, mode, night);
}

function why(env, key, mode) {
  var m = marks(env)[key];
  if (m === 'avoid') return 'You marked this area avoid';
  if (m === 'ok') return 'You marked this area ok';
  var sets = load(env);
  for (var i = 0; i < sets.length; i++) {
    var c = sets[i].cells[key];
    if (c) return (mode === 'car' ? c.wd : c.ww) || '';
  }
  return '';
}

function spiking(env, key) {
  var sets = load(env);
  for (var i = 0; i < sets.length; i++) if (sets[i].cells[key]) return !!sets[i].cells[key].s;
  return false;
}

function isNight(ms) {
  var h = new Date(ms == null ? Date.now() : ms).getHours();
  return h < 6 || h >= 20;
}

// Penalty per 100 m inside a cell: nothing under CAUTION, then quadratic so
// a hot block costs far more than a long stretch of mild ones.
function pen(s) { return s < CAUTION ? 0 : (s - 4) * (s - 4); }

function metres(lat1, lon1, lat2, lon2) {
  var k = Math.PI / 180, x = (lon2 - lon1) * k * Math.cos((lat1 + lat2) / 2 * k), y = (lat2 - lat1) * k;
  return Math.sqrt(x * x + y * y) * 6371008;
}

// What a route costs: its time plus k(mode, night) seconds per risk unit,
// a unit being 100 m through a cell scored pen(). hot = distinct cells at
// AVOID or above it crosses.
function routeScore(env, r, mode, night) {
  var L = r.line, n = L.length / 2, seen = {}, risk = 0, hot = 0, hotKeys = [];
  for (var i = 0; i + 1 < n; i++) {
    var a0 = L[2 * i], o0 = L[2 * i + 1], a1 = L[2 * i + 2], o1 = L[2 * i + 3];
    var m = metres(a0, o0, a1, o1), parts = Math.max(1, Math.ceil(m / 30));
    for (var p = 0; p < parts; p++) {
      var f = (p + 0.5) / parts, k = keyAt(env, a0 + (a1 - a0) * f, o0 + (o1 - o0) * f).key;
      var s = score(env, k, mode, night);
      if (!s) continue;
      risk += pen(s) * (m / parts) / 100;
      if (s >= AVOID && !seen[k]) { seen[k] = 1; hot++; hotKeys.push(k); }
    }
  }
  var kk = (K[mode] || K.walk)[night ? 1 : 0];
  return { cost: r.time + kk * risk, risk: risk, hot: hot, hotKeys: hotKeys };
}

// Cells drawn on the map: score >= min inside bbox, marks included.
function cellsIn(env, b, mode, night, min) {
  var g = grid(env), out = [], mk = marks(env);
  var i0 = Math.floor(b.minLat / g.dLat), i1 = Math.floor(b.maxLat / g.dLat);
  var j0 = Math.floor(b.minLon / g.dLon), j1 = Math.floor(b.maxLon / g.dLon);
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > 40000) return out;   // zoomed far out
  var sets = load(env), seen = {};
  function take(key) {
    if (seen[key]) return;
    seen[key] = 1;
    var ij = key.split(','), i = +ij[0], j = +ij[1];
    if (i < i0 || i > i1 || j < j0 || j > j1) return;
    var s = score(env, key, mode, night);
    if (s >= min || mk[key]) out.push({ i: i, j: j, s: s, mark: mk[key] || null, spike: spiking(env, key) });
  }
  for (var si = 0; si < sets.length; si++) {
    var bb = sets[si].bbox;
    if (bb.maxLat < b.minLat || bb.minLat > b.maxLat || bb.maxLon < b.minLon || bb.minLon > b.maxLon) continue;
    for (var key in sets[si].cells) take(key);
  }
  for (var mkey in mk) take(mkey);
  return out;
}

// Valhalla exclude_polygons for the worst cells between from and to: score
// EXCLUDE (and user 'avoid' marks) inside the trip's box grown by ~1 km,
// never the cells you start or end in (no route at all), horizontal runs
// merged into one rectangle, and the total perimeter kept under the public
// server's 10 km cap.
function excludes(env, from, to, mode, night) {
  var g = grid(env), pad = 0.009;
  var b = { minLat: Math.min(from.lat, to.lat) - pad, maxLat: Math.max(from.lat, to.lat) + pad,
            minLon: Math.min(from.lon, to.lon) - pad * 1.3, maxLon: Math.max(from.lon, to.lon) + pad * 1.3 };
  var cells = cellsIn(env, b, mode, night, EXCLUDE).filter(function (c) {
    if (c.mark === 'ok' || c.s < EXCLUDE) return false;
    var la = (c.i + 0.5) * g.dLat, lo = (c.j + 0.5) * g.dLon;
    return metres(la, lo, from.lat, from.lon) > 250 && metres(la, lo, to.lat, to.lon) > 250;
  });
  cells.sort(function (a, b) { return a.i - b.i || a.j - b.j; });
  var runs = [];
  for (var c = 0; c < cells.length; c++) {
    var last = runs[runs.length - 1];
    if (last && last.i === cells[c].i && last.j1 + 1 === cells[c].j) last.j1 = cells[c].j;
    else runs.push({ i: cells[c].i, j0: cells[c].j, j1: cells[c].j });
  }
  var hM = g.dLat * 111195, wM = g.dLon * 111195 * Math.cos(from.lat * Math.PI / 180);
  var out = [], budget = 9000;
  for (var r = 0; r < runs.length; r++) {
    var R = runs[r], per = 2 * (hM + wM * (R.j1 - R.j0 + 1));
    if (per > budget) break;
    budget -= per;
    var la0 = R.i * g.dLat, la1 = la0 + g.dLat, lo0 = R.j0 * g.dLon, lo1 = (R.j1 + 1) * g.dLon;
    out.push([[lo0, la0], [lo1, la0], [lo1, la1], [lo0, la1], [lo0, la0]]);
  }
  return out;
}

function markOf(env, key) { return marks(env)[key] || null; }

function mark(env, key, what) {
  var mk = marks(env);
  if (what) mk[key] = what; else delete mk[key];
  try { env.fs.write(MARKS, JSON.stringify(mk)); } catch (e) {}
  _marksRev++;
}

function version(env) {
  var sets = load(env), v = _marksRev + ':';
  for (var i = 0; i < sets.length; i++) v += (sets[i].built || 0) + ',';
  return v;
}

function hasData(env) { return load(env).length > 0; }

// Is there data for the area around (lat, lon)?
function covers(env, lat, lon) { return !!setFor(env, lat, lon); }

// Data was rebuilt: drop the loaded copy.
function reload() { _sets = null; _marks = null; _marksRev++; }

module.exports = {
  CAUTION: CAUTION, AVOID: AVOID, cellAt: cellAt, keyAt: keyAt, grid: grid, score: score, why: why,
  isNight: isNight, routeScore: routeScore, excludes: excludes, cellsIn: cellsIn,
  mark: mark, markOf: markOf, version: version, hasData: hasData, covers: covers, reload: reload
};
