// Routing for app.map directions: Valhalla on valhalla1.openstreetmap.de
// (FOSSGIS, keyless, fair use: send a UA, fetch only on a user action) for
// walk / bike / car, its maneuvers folded into the few steps an e-ink banner
// can show. OSRM's public server was the first candidate; for walking it
// leaves sidewalk legs unnamed ("turn left", 1.7 km), Valhalla names them.
//
//   route(env, from, to, mode, cb)    cb(err, route); memory, then disk, then net
//   summary(env, from, to, mode, cb)  cb(err, {time, dist}); the mode chips
//   routeSafe(env, from, to, mode, opts, cb)  the fastest route vs Valhalla's
//                                     alternates with opts.exclude polygons,
//                                     the lowest opts.score(route).cost wins
//   parse(json, mode) -> route        pure: decode + merge (node-testable)
//   snap(route, lat, lon, hint)       -> {along, off, seg, lat, lon}
//   nextStep(route, along)            -> index of the next maneuver ahead
//   fmtDist(m), fmtTime(s)            "180 m" / "1.7 km", "49 min" / "1 h 05"
//
// from/to are {lat, lon}. A route is {mode, time (s), dist (m), line
// (Float64Array lat,lon,...), cum (Float64Array m at each vertex), steps,
// bbox}; a step is {type, turn, verb, street, dist (m after it), at (vertex),
// along (m), lat, lon}. turn is the arrow: start, arrive, straight, left,
// right, slight-left, slight-right, sharp-left, sharp-right, uturn, roundabout.

var URL = 'https://valhalla1.openstreetmap.de/route?json=';
var UA = 'Berrry-Map/1.0 (+https://github.com/Berrry-Computer/berrry-os)';
var COSTING = { walk: 'pedestrian', bike: 'bicycle', car: 'auto' };
var DIR = 'routes';
var FOLD_UNNAMED_M = 150;   // an unnamed leg shorter than this is a kink, not a step

var _mem = {};      // key -> route, this process
var _inflight = {}; // key -> [cb]

function key(from, to, mode, kind) {
  function c(p) { return p.lat.toFixed(4) + ',' + p.lon.toFixed(4); }
  return (kind || 'r') + '_' + mode + '_' + c(from) + '_' + c(to);
}

function request(from, to, mode, full) {
  return {
    locations: [{ lat: from.lat, lon: from.lon }, { lat: to.lat, lon: to.lon }],
    costing: COSTING[mode] || 'pedestrian',
    units: 'kilometers',
    directions_type: full ? 'instructions' : 'none'
  };
}

// Encoded polyline at 1e6 precision -> Float64Array lat,lon,...
function decodeLine(str) {
  var out = [], idx = 0, lat = 0, lon = 0;
  while (idx < str.length) {
    for (var k = 0; k < 2; k++) {
      var shift = 0, result = 0, b;
      do { b = str.charCodeAt(idx++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      var d = (result & 1) ? ~(result >> 1) : (result >> 1);
      if (k === 0) lat += d; else lon += d;
    }
    out.push(lat / 1e6, lon / 1e6);
  }
  return new Float64Array(out);
}

var R_EARTH = 6371008;
function metres(lat1, lon1, lat2, lon2) {
  var k = Math.PI / 180, x = (lon2 - lon1) * k * Math.cos((lat1 + lat2) / 2 * k), y = (lat2 - lat1) * k;
  return Math.sqrt(x * x + y * y) * R_EARTH;
}

var TURN = {
  1: 'start', 2: 'start', 3: 'start', 4: 'arrive', 5: 'arrive', 6: 'arrive',
  7: 'straight', 8: 'straight', 17: 'straight', 22: 'straight',
  9: 'slight-right', 18: 'slight-right', 20: 'slight-right', 23: 'slight-right', 37: 'slight-right',
  10: 'right', 11: 'sharp-right', 12: 'uturn', 13: 'uturn', 14: 'sharp-left', 15: 'left',
  16: 'slight-left', 19: 'slight-left', 21: 'slight-left', 24: 'slight-left', 38: 'slight-left',
  26: 'roundabout', 27: 'roundabout'
};
// Types that only say "carry on along this street": folded into the step before
// when the street is the same.
var CARRY_ON = { 7: 1, 8: 1, 9: 1, 16: 1, 17: 1, 22: 1, 23: 1, 24: 1, 25: 1, 37: 1, 38: 1 };

var VERB = {
  straight: 'Continue', left: 'Turn left', right: 'Turn right',
  'slight-left': 'Bear left', 'slight-right': 'Bear right',
  'sharp-left': 'Turn sharp left', 'sharp-right': 'Turn sharp right', uturn: 'Make a U-turn'
};
var CARDINAL = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];

var SUFFIX = [[/\bStreet$/, 'St'], [/\bAvenue$/, 'Ave'], [/\bBoulevard$/, 'Blvd'], [/\bRoad$/, 'Rd'],
              [/\bDrive$/, 'Dr'], [/\bLane$/, 'Ln'], [/\bPlace$/, 'Pl'], [/\bCourt$/, 'Ct'],
              [/\bHighway$/, 'Hwy'], [/\bParkway$/, 'Pkwy'], [/\bTerrace$/, 'Ter']];
function shortName(n) {
  for (var i = 0; i < SUFFIX.length; i++) n = n.replace(SUFFIX[i][0], SUFFIX[i][1]);
  return n;
}

// Banner wording: verb + street, e.g. "Turn right onto" + "Market St".
function wording(m, turn, street) {
  if (turn === 'start') {
    var dir = CARDINAL[Math.round(((m.bearing_after || 0) % 360) / 45) % 8];
    return { verb: 'Head ' + dir + (street ? ' on' : ''), street: street };
  }
  if (turn === 'arrive') {
    var side = m.type === 5 ? 'on the right' : m.type === 6 ? 'on the left' : '';
    return { verb: 'Arrive', street: side };
  }
  if (turn === 'roundabout') {
    return { verb: String(m.instruction || 'Roundabout').replace(/\.$/, ''), street: '' };
  }
  // Ramps and exits: worded as such, with Valhalla's exit number and
  // 'toward' from its instruction. As plain slight turns they read 'Bear
  // right onto I 80 East' then 'Bear right' (a ramp, then an exit).
  var ins = String(m.instruction || '');
  var toward = /toward ([^.]+)\.?$/.exec(ins);
  toward = toward ? shortName(toward[1].split('/')[0].trim()) : '';
  if (m.type >= 17 && m.type <= 19) {
    if (street) return { verb: 'Take ramp onto', street: street };
    return { verb: 'Take ramp', street: toward ? 'toward ' + toward : '' };
  }
  if (m.type === 20 || m.type === 21) {
    var ex = /exit (\w+)/i.exec(ins), num = ex && ex[1] !== 'toward' && ex[1] !== 'onto' ? ex[1] : '';
    return { verb: 'Take exit' + (num ? ' ' + num : ''), street: toward ? 'toward ' + toward : street };
  }
  // Unnamed but kept (a long path): Valhalla's sentence says more than 'Bear right'.
  if (!street && ins && !/the walkway|the crosswalk/.test(ins)) {
    return { verb: ins.replace(/\.$/, ''), street: '' };
  }
  return { verb: VERB[turn] + (street ? (turn === 'straight' ? ' on' : ' onto') : ''), street: street };
}

// Valhalla maneuvers -> steps. One rule, two halves:
//  - an unnamed leg under FOLD_UNNAMED_M (a walkway kink, a crosswalk) and
//  - a "carry on" maneuver on the street we are already on
// fold into the step before. Start and arrival are always kept.
function merge(mans) {
  var out = [];
  for (var i = 0; i < mans.length; i++) {
    var m = mans[i], turn = TURN[m.type] || 'straight';
    var name = (m.street_names && m.street_names[0]) || '';
    var len = (m.length || 0) * 1000;
    var prev = out[out.length - 1];
    if (prev && turn !== 'start' && turn !== 'arrive') {
      var kink = !name && len < FOLD_UNNAMED_M;
      // An unnamed keep-left/right right after a ramp or exit is still that
      // exit ('Take exit 11' then 'Keep right toward University Avenue').
      if (!name && CARRY_ON[m.type] && prev.type >= 17 && prev.type <= 21) kink = true;
      var same = name && name === prev.name && CARRY_ON[m.type];
      if (kink || same) { prev.dist += len; continue; }
    }
    var street = name ? shortName(name) : '';
    var w = wording(m, turn, street);
    out.push({ type: m.type, turn: turn, verb: w.verb, street: w.street, name: name,
               dist: len, at: m.begin_shape_index || 0 });
  }
  return out;
}

function parse(json, mode) {
  var trip = json && json.trip;
  if (!trip || trip.status !== 0 || !trip.legs || !trip.legs.length) {
    throw new Error((json && (json.error || json.status_message)) || 'No route');
  }
  var leg = trip.legs[0];
  var line = decodeLine(leg.shape || '');
  var n = line.length / 2, cum = new Float64Array(n);
  var minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
  for (var i = 0; i < n; i++) {
    var la = line[2 * i], lo = line[2 * i + 1];
    if (i) cum[i] = cum[i - 1] + metres(line[2 * i - 2], line[2 * i - 1], la, lo);
    if (la < minLat) minLat = la; if (la > maxLat) maxLat = la;
    if (lo < minLon) minLon = lo; if (lo > maxLon) maxLon = lo;
  }
  var steps = merge(leg.maneuvers || []);
  for (var s = 0; s < steps.length; s++) {
    var at = Math.min(steps[s].at, n - 1);
    steps[s].at = at;
    steps[s].along = cum[at];
    steps[s].lat = line[2 * at];
    steps[s].lon = line[2 * at + 1];
  }
  return {
    mode: mode, time: trip.summary.time, dist: trip.summary.length * 1000,
    line: line, cum: cum, steps: steps,
    bbox: { minLat: minLat, maxLat: maxLat, minLon: minLon, maxLon: maxLon }
  };
}

function fetchJson(env, body, cb) {
  if (typeof netUnavailable === 'function' && netUnavailable(env)) { cb(NET_OFFLINE_MSG); return; }
  env.http(URL + encodeURIComponent(JSON.stringify(body)), { headers: { 'User-Agent': UA } }, function (res) {
    var json = res && (res.json || (res.body && safeJson(res.body)));
    if (res && res.status === 200 && json) { cb(null, json); return; }
    if (typeof isNetError === 'function' && isNetError(res)) { cb(netErrorText(res, env)); return; }
    // Valhalla explains a 400 (no path, too far) in the body.
    cb((json && (json.error || json.status_message)) || ('Routing failed (' + (res && res.status) + ')'));
  });
}

function safeJson(s) { try { return JSON.parse(s); } catch (e) { return null; } }

// The trip as fetched, minus what parse() never reads: that is the disk copy.
function slim(json) {
  var t = json.trip, leg = t.legs[0], mans = [];
  for (var i = 0; i < leg.maneuvers.length; i++) {
    var m = leg.maneuvers[i];
    mans.push({ type: m.type, street_names: m.street_names, length: m.length,
                begin_shape_index: m.begin_shape_index, bearing_after: m.bearing_after,
                instruction: m.instruction });
  }
  return { trip: { status: 0, summary: { time: t.summary.time, length: t.summary.length },
                   legs: [{ shape: leg.shape, maneuvers: mans }] } };
}

// Shared fetch: callers asking for the same key while it is in flight wait on it.
function once(k, start, cb) {
  if (_inflight[k]) { _inflight[k].push(cb); return; }
  _inflight[k] = [cb];
  start(function (err, val) {
    var cbs = _inflight[k];
    delete _inflight[k];
    for (var i = 0; i < cbs.length; i++) cbs[i](err, val);
  });
}

function route(env, from, to, mode, cb) {
  var k = key(from, to, mode);
  if (_mem[k]) { cb(null, _mem[k]); return; }
  var disk = env.fs && env.fs.read && env.fs.read(DIR + '/' + k + '.json');
  if (disk) {
    try { _mem[k] = parse(JSON.parse(disk), mode); cb(null, _mem[k]); return; } catch (e) {}
  }
  once(k, function (done) {
    fetchJson(env, request(from, to, mode, true), function (err, json) {
      if (err) { done(err); return; }
      var r;
      try { r = parse(json, mode); } catch (e) { done(String(e.message || e)); return; }
      _mem[k] = r;
      try { env.fs.write(DIR + '/' + k + '.json', JSON.stringify(slim(json))); evict(env); } catch (e) {}
      done(null, r);
    });
  }, cb);
}

// Safer routing (docs/safe-routing.md, option A): Valhalla can only avoid
// areas outright (exclude_polygons), so ask for up to 2 alternates around the
// worst cells and let opts.score(route) -> {cost, hot} pick among those and
// the plain fastest route. opts.tag names the risk data + time of day for the
// cache. The pick gets .safety = {fastest: {time, dist, hot}, hot, fastest:
// bool}. A request the exclusions make impossible is asked again without them.
function routeSafe(env, from, to, mode, opts, cb) {
  var k = key(from, to, mode, 'x' + (opts.tag || ''));
  if (_mem[k]) { cb(null, _mem[k]); return; }
  once(k, function (done) {
    route(env, from, to, mode, function (err, fast) {
      if (err) { done(err); return; }
      var body = request(from, to, mode, true);
      body.alternates = 2;
      if (opts.exclude && opts.exclude.length) body.exclude_polygons = opts.exclude;
      fetchJson(env, body, function (err2, json) {
        if (err2 && body.exclude_polygons) {
          delete body.exclude_polygons;
          fetchJson(env, body, function (err3, json3) { finish(err3 ? null : json3); });
          return;
        }
        finish(err2 ? null : json);
      });
      function finish(json) {
        var cands = [fast], trips = json ? [json].concat(json.alternates || []) : [];
        for (var i = 0; i < trips.length; i++) {
          try { cands.push(parse(trips[i], mode)); } catch (e) {}
        }
        var best = null, bestS = null, fastS = opts.score(fast);
        for (var c = 0; c < cands.length; c++) {
          var sc = c ? opts.score(cands[c]) : fastS;
          if (!best || sc.cost < bestS.cost - 1) { best = cands[c]; bestS = sc; }
        }
        var pick = best === fast ? shallow(fast) : best;
        pick.safety = { fastest: { time: fast.time, dist: fast.dist, hot: fastS.hot }, hot: bestS.hot,
                        isFastest: best === fast, hotKeys: bestS.hotKeys || [] };
        _mem[k] = pick;
        done(null, pick);
      }
    });
  }, cb);
}

function shallow(r) { var o = {}; for (var f in r) o[f] = r[f]; return o; }

// Each start point (every reroute) is a new file: keep the newest KEEP.
var KEEP = 50;
function evict(env) {
  var list = env.fs && env.fs.readDirStat && env.fs.readDirStat(DIR);
  if (!list || list.length <= KEEP) return;
  list = list.filter(function (e) { return !e.isDir; }).sort(function (a, b) { return b.mtime - a.mtime; });
  for (var i = KEEP; i < list.length; i++) env.fs.unlink(DIR + '/' + list[i].name);
}

function summary(env, from, to, mode, cb) {
  var full = _mem[key(from, to, mode)];
  if (full) { cb(null, { time: full.time, dist: full.dist }); return; }
  var k = key(from, to, mode, 's');
  if (_mem[k]) { cb(null, _mem[k]); return; }
  once(k, function (done) {
    fetchJson(env, request(from, to, mode, false), function (err, json) {
      var t = json && json.trip;
      if (err || !t || !t.summary) { done(err || 'No route'); return; }
      _mem[k] = { time: t.summary.time, dist: t.summary.length * 1000 };
      done(null, _mem[k]);
    });
  }, cb);
}

// Nearest point on the line to (lat, lon). hint (a segment index) only breaks
// near-ties forward, so a route that doubles back keeps the leg you are on.
function snap(r, lat, lon, hint) {
  var L = r.line, n = L.length / 2;
  var kx = Math.cos(lat * Math.PI / 180) * Math.PI / 180 * R_EARTH, ky = Math.PI / 180 * R_EARTH;
  var best = { off: Infinity, seg: 0, t: 0 };
  for (var i = 0; i + 1 < n; i++) {
    var ax = (L[2 * i + 1] - lon) * kx, ay = (L[2 * i] - lat) * ky;
    var bx = (L[2 * i + 3] - lon) * kx, by = (L[2 * i + 2] - lat) * ky;
    var dx = bx - ax, dy = by - ay, d2 = dx * dx + dy * dy;
    var t = d2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / d2)) : 0;
    var px = ax + dx * t, py = ay + dy * t, off = Math.sqrt(px * px + py * py);
    if (hint != null && i < hint) off += 15;   // behind you: prefer what is ahead
    if (off < best.off) best = { off: off, seg: i, t: t };
  }
  if (n < 2) return { along: 0, off: Infinity, seg: 0, lat: lat, lon: lon };
  var s = best.seg, segLen = r.cum[s + 1] - r.cum[s];
  var slat = L[2 * s] + (L[2 * s + 2] - L[2 * s]) * best.t, slon = L[2 * s + 1] + (L[2 * s + 3] - L[2 * s + 1]) * best.t;
  return { along: r.cum[s] + segLen * best.t, off: metres(lat, lon, slat, slon), seg: s, lat: slat, lon: slon };
}

// The next maneuver still ahead of `along` metres (you are within a few metres
// of a turn = it is behind you), clamped to the arrival step.
function nextStep(r, along) {
  for (var i = 1; i < r.steps.length; i++) if (r.steps[i].along > along + 8) return i;
  return r.steps.length - 1;
}

// The point `m` metres along the route (clamped to its ends).
function pointAt(r, m) {
  var cum = r.cum, L = r.line, n = cum.length;
  if (m <= 0) return { lat: L[0], lon: L[1] };
  if (m >= cum[n - 1]) return { lat: L[2 * n - 2], lon: L[2 * n - 1] };
  var lo = 0, hi = n - 1;
  while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (cum[mid] <= m) lo = mid; else hi = mid; }
  var f = (m - cum[lo]) / ((cum[hi] - cum[lo]) || 1);
  return { lat: L[2 * lo] + (L[2 * hi] - L[2 * lo]) * f, lon: L[2 * lo + 1] + (L[2 * hi + 1] - L[2 * lo + 1]) * f };
}

// Bearing from a to b in radians, clockwise from north.
function bearing(a, b) {
  var k = Math.PI / 180;
  return Math.atan2((b.lon - a.lon) * Math.cos((a.lat + b.lat) / 2 * k), b.lat - a.lat);
}

// US units by default (the phone is used in the US; venue detail already
// says mi): ft under 0.1 mi, then mi with one decimal, whole past 10.
// setUnits('metric') switches to m / km.
var _units = 'imperial';
function setUnits(u) { _units = u === 'metric' ? 'metric' : 'imperial'; }

function fmtDist(m) {
  if (_units === 'metric') {
    if (m >= 1000) return (m / 1000).toFixed(m >= 10000 ? 0 : 1) + ' km';
    if (m >= 100) return Math.round(m / 10) * 10 + ' m';
    return Math.max(0, Math.round(m / 5) * 5) + ' m';
  }
  var mi = m / 1609.344, ft = m * 3.28084;
  if (mi >= 10) return Math.round(mi) + ' mi';
  if (mi >= 0.1) return mi.toFixed(1) + ' mi';
  if (ft >= 100) return Math.round(ft / 50) * 50 + ' ft';
  return Math.max(0, Math.round(ft / 10) * 10) + ' ft';
}

function fmtTime(s) {
  var min = Math.max(1, Math.round(s / 60));
  if (min < 60) return min + ' min';
  return Math.floor(min / 60) + ' h ' + ('0' + (min % 60)).slice(-2);
}

module.exports = {
  MODES: ['walk', 'bike', 'car'], route: route, routeSafe: routeSafe, summary: summary, parse: parse, merge: merge,
  decodeLine: decodeLine, snap: snap, nextStep: nextStep, metres: metres, pointAt: pointAt, bearing: bearing,
  fmtDist: fmtDist, fmtTime: fmtTime, setUnits: setUnits, key: key
};
