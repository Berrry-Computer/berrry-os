// Directions for app.map (design deck: data/ui/directions/pages.json).
//   Overview  the whole route fitted, a time per mode, Steps, Start
//   Navigate  live: GPS fixes move you along, rerouting when off route;
//             stepped: < > page the turns by hand (no fix, or you chose a step)
// Routes come from lib/_route.js. Everything floats over the full-bleed map;
// the line is drawn into the map area by drawLine (tiles canvas / raster).
//
// env.state.dir = { to, from, mode, phase: 'overview'|'nav', step, sheet,
//   page, manual, follow, fitted }. The route itself lives in _route.js's
// memory + disk cache, keyed by (from, to, mode).

var R = require('./_route.js');
var android = require('./_android.js');
var risk = require('./_risk.js');

var POLL_MS = 2000;          // GPS poll while navigating
var LIVE_ACC_M = 60;         // a fix this good (and fresh) drives Live
var LIVE_AGE_MS = 30000;
var OFF_ROUTE_M = 40;        // off by this much on two fixes in a row: reroute
var REROUTE_GAP_MS = 20000;
var ARRIVE_M = 25;
var AWAY_M = 300;            // a fixed start farther than this from you: stepped, not live
var GOOD_FIX_M = 30;         // a start this precise is not refined any more
var MODE_LABEL = { walk: 'Walk', bike: 'Bike', car: 'Car' };

var A = null;                // the map's helpers (bind)
var _route = null, _routeKey = '', _loading = '', _err = '';
var _times = {}, _timesAsked = {};
var _lastTimes = {};         // mode -> last time shown, kept while a new one loads
var _snap = null, _offN = 0, _lastReroute = 0, _lastPoll = 0, _rev = 0;

function bind(api) { A = api; }
function dir(env) { return env.state && env.state.dir || null; }
function active(env) { return !!dir(env); }
function bump() { _rev++; }
function to(env) { var d = dir(env); return d ? d.to : null; }

// opts.back: the trip came from another screen (an event, an SMS, a link),
// so Done on arrival goes back there.
function start(env, to, opts) {
  var s = env.state;
  s.dir = { to: { lat: to.lat, lon: to.lon, name: String(to.name || 'Destination') },
            from: opts && opts.from ? { lat: opts.from.lat, lon: opts.from.lon, name: opts.from.name } : null,
            mode: s.dirMode || 'walk', phase: 'overview', step: 1,
            sheet: false, page: 0, manual: false, follow: true, fitted: false,
            back: !!(opts && opts.back) };
  _rerouting = false; _failKey = '';
  _route = null; _routeKey = ''; _err = ''; _snap = null; _offN = 0; _lastTimes = {}; _startWhenReady = false;
  A.requestLocation(env);
  bump();
}

// The screen stays on while navigating (the phone sleeping mid-trip pauses
// the app and leaves a stale map on the panel); off in every other phase.
var _awake = false;
function awake(env, on) {
  if (on === _awake) return;
  _awake = on;
  android.keepScreenOn(env, on);
}

// Leaving the map (destroy): GPS and the screen lock go, directions stay in
// state for the next open.
function leave(env) {
  A.watchGps(env, false);
  awake(env, false);
}

// A buzz before each turn: short at FAR_M, double at the turn, long on
// arrival. Farther out for faster modes. Once per step.
var BUZZ = { walk: [150, 20], bike: [250, 40], car: [600, 80] };
var _buzzStep = -1, _buzzFar = false, _buzzNear = false;
function buzz(env, d, toTurnM) {
  var b = BUZZ[d.mode] || BUZZ.walk;
  if (d.step !== _buzzStep) { _buzzStep = d.step; _buzzFar = toTurnM <= b[0]; _buzzNear = toTurnM <= b[1]; return; }
  if (!_buzzNear && toTurnM <= b[1]) { _buzzNear = _buzzFar = true; android.vibratePattern(env, [0, 90, 120, 90]); }
  else if (!_buzzFar && toTurnM <= b[0]) { _buzzFar = true; android.vibrate(env, 90); }
}

function stop(env) {
  var d = dir(env), s = env.state;
  // Leave the map on the destination (its pin stays), not wherever it was.
  if (d && d.to) {
    s.zoom = Math.max(Math.min(s.zoom, 16), 14);
    s.cx = A.lon2x(d.to.lon, s.zoom); s.cy = A.lat2y(d.to.lat, s.zoom);
    A.sync(s);
  }
  delete env.state.dir;
  A.watchGps(env, false);
  awake(env, false);
  _route = null; _routeKey = ''; _snap = null;
  env.timer(5000);
  bump();
}

function gpsGood() {
  var g = A.gps();
  return g.valid && g.acc != null && g.acc <= LIVE_ACC_M && Date.now() - (g.t || 0) < LIVE_AGE_MS;
}

// The route start when it is you: me marks it as following the fix.
function me(g) { return { lat: g.lat, lon: g.lon, name: 'My location', me: true, acc: g.acc }; }

function fromLabel(d) {
  if (!d.from) return 'Finding you...';
  if (d.from.me && d.from.acc > 25) return d.from.name + ' ±' + R.fmtDist(d.from.acc);
  return d.from.name;
}

function isLive(d) { return d.phase === 'nav' && !d.manual && gpsGood(); }

// Ask for a route when (from, to, mode) has none; the reply repaints.
// A failed key is not asked again for RETRY_MS: the error repaint would
// otherwise ask again at once, a request loop while offline.
var RETRY_MS = 30000;
var _failKey = '', _failAt = 0, _rerouting = false;
// Risk on (the map's Risk toggle, on by default) and data for this area: the
// route comes from routeSafe, scored for this mode and time of day.
function safeOpts(env, d) {
  if (env.state.riskOn === false || !risk.hasData(env)) return null;
  var night = risk.isNight();
  return {
    tag: (night ? 'n' : 'd') + risk.version(env), night: night,
    score: function (r) { return risk.routeScore(env, r, d.mode, night); }
  };
}

function routeKey(env, d) {
  var o = safeOpts(env, d);
  return R.key(d.from, d.to, d.mode) + (o ? '|' + o.tag : '');
}

function ensureRoute(env, d) {
  var k = routeKey(env, d), opts = safeOpts(env, d);
  if (_routeKey === k || _loading === k) return;
  if (_failKey === k && Date.now() - _failAt < RETRY_MS) return;
  _loading = k;
  if (!_rerouting) _err = '';
  if (opts) opts.exclude = risk.excludes(env, d.from, d.to, d.mode, opts.night);
  var got = function (err, r) {
    if (_loading === k) _loading = '';
    var cur = dir(env);
    if (!cur || routeKey(env, cur) !== k) return;
    if (err) {
      _failKey = k; _failAt = Date.now(); _err = String(err);
      // A failed reroute keeps the old line: better than no route mid-trip.
      if (!(_rerouting && _route)) { _route = null; _routeKey = ''; }
    } else {
      _route = r; _routeKey = k; _snap = null; _err = '';
      if (_startWhenReady && cur.phase === 'overview') startNav(env, cur);
      if (cur.phase === 'nav') cur.step = 1;   // a new route: its own step numbers
      _lastTimes[cur.mode] = { time: r.time, dist: r.dist };
    }
    _rerouting = false;
    bump();
    env.timeout(1);
  };
  if (opts) R.routeSafe(env, d.from, d.to, d.mode, opts, got);
  else R.route(env, d.from, d.to, d.mode, got);
}

function ensureTimes(env, d) {
  for (var i = 0; i < R.MODES.length; i++) {
    var m = R.MODES[i], k = R.key(d.from, d.to, m);
    // The shown mode's time comes with its route.
    if (m === d.mode || _times[k] || _timesAsked[k]) continue;
    _timesAsked[k] = true;
    (function (m, k) {
      R.summary(env, d.from, d.to, m, function (err, t) {
        // A refusal (Valhalla caps walk/bike distance) shows as a dash.
        // Valhalla caps walk/bike at 100 km ('exceeds the max distance').
        _times[k] = err ? { none: /distance|exceed/i.test(String(err)) ? 'too far' : 'no route' } : t;
        _lastTimes[m] = _times[k];
        bump(); env.timeout(1);
      });
    })(m, k);
  }
}

// Per frame, before layout: origin, route, chip times, and Navigate's tracking.
function frame(env) {
  var d = dir(env);
  if (!d) return;
  var s = env.state, g = A.gps();
  // GPS stays on while directions are open; hosts without a listener poll.
  // GPS on only while it is needed: Navigate, or Overview until the start
  // point is one good fix (then the route stays put anyway).
  var needGps = d.phase === 'nav' ||
    (d.phase === 'overview' && (!d.from || (d.from.me && !(d.from.acc <= GOOD_FIX_M))));
  var watching = A.watchGps(env, needGps);
  awake(env, d.phase === 'nav');
  if (!d.from) {
    if (!g.valid) { A.requestLocation(env); env.timeout(1000); return; }
    d.from = me(g);
  }
  // Before Start, "My location" follows the fix as it improves: the first one
  // is often network at ±500 m. A move beyond the fix's own error re-routes.
  // Once one fix is good (GOOD_FIX_M) the start stays put: every later fix
  // moving it re-fetched the route and all three chip times (they blinked
  // with each GPS fix, and in a moving car never settled).
  if (d.phase === 'overview' && d.from.me && g.valid && g.acc != null && !(d.from.acc <= GOOD_FIX_M)) {
    var moved = R.metres(d.from.lat, d.from.lon, g.lat, g.lon);
    var was = fromLabel(d);
    if (g.acc <= d.from.acc / 2 && moved > Math.max(50, g.acc)) {
      d.from = me(g); d.fitted = false; bump();
    } else if (g.acc < d.from.acc) {
      d.from.acc = g.acc;
      if (fromLabel(d) !== was) bump();
    }
  }
  if (needGps && !watching && d.from.me && d.phase === 'overview' && Date.now() - _lastPoll >= POLL_MS) {
    _lastPoll = Date.now(); A.requestLocation(env);
  }
  ensureRoute(env, d);
  if (d.phase === 'overview') ensureTimes(env, d);
  if (!_route) return;

  if (d.phase === 'overview' && !d.fitted) d.fitted = fit(env);
  if (d.phase !== 'nav') return;

  if (!watching && Date.now() - _lastPoll >= POLL_MS) { _lastPoll = Date.now(); A.requestLocation(env); }
  if (!isLive(d)) {
    _snap = null;
    updateRotation(env);
    return;
  }
  var sn = R.snap(_route, g.lat, g.lon, _snap ? _snap.seg : null);
  sn.fixLat = g.lat; sn.fixLon = g.lon;
  _snap = sn;
  // Per new fix (a frame can come without one): speed along the route,
  // and the off-route count.
  var newFix = g.t !== _lastFixT;
  if (newFix) {
    var dt = (g.t - _lastFixT) / 1000;
    if (_prevAlong != null && dt > 0.3 && dt < 30) {
      var v = (sn.along - _prevAlong) / dt;
      if (v >= 0 && v < 80) _speed = _speed == null ? v : _speed * 0.6 + v * 0.4;
    }
    _prevAlong = sn.along; _lastFixT = g.t;
  }
  // Off route twice in a row: route again from here.
  if (newFix) { if (sn.off > Math.max(OFF_ROUTE_M, g.acc || 0)) _offN++; else _offN = 0; }
  if (_offN >= 2 && Date.now() - _lastReroute > REROUTE_GAP_MS && !_loading) {
    _lastReroute = Date.now(); _offN = 0;
    d.from = me(g);
    _rerouting = true; bump();
    ensureRoute(env, d);
    // The new route may land right here (disk/memory cache, called back in
    // ensureRoute): sn is a position on the old one, so snap again on it.
    if (_snap !== sn && _route) {
      sn = R.snap(_route, g.lat, g.lon, null);
      sn.fixLat = g.lat; sn.fixLon = g.lon;
      _snap = sn; _prevAlong = sn.along;
    }
  }
  d.step = R.nextStep(_route, sn.along);
  // Arrived: GPS off, the map goes north-up and a card says so.
  if (d.step === _route.steps.length - 1 && _route.steps[d.step].along - sn.along <= ARRIVE_M) {
    d.phase = 'arrived'; d.sheet = false;
    A.watchGps(env, false);
    awake(env, false);
    android.vibrate(env, 300);
    env.timer(5000);
    // North up again, the destination in the space above the card.
    var L0 = A.layout();
    s.zoom = Math.max(s.zoom, 17);
    s.cx = A.lon2x(d.to.lon, s.zoom);
    s.cy = A.lat2y(d.to.lat, s.zoom) + (L0 ? (L0.controlY + L0.btnSz - (L0.btnSz + 150)) / 2 - (L0.mapTop + L0.mapH / 2) : 0) * -1;
    A.sync(s);
    bump();
    return;
  }
  if (newFix) buzz(env, d, _route.steps[d.step].along - sn.along);
  updateRotation(env);
  var want = navZoom(d);
  if (d.follow && s.zoom !== want) { s.zoom = want; followYou(env, sn, true); }
  else if (d.follow) followYou(env, sn);
}

// Zoom by mode, and further out on a freeway: walk 17, bike 16, car 15,
// car over 45 mph 14 (back under 34 mph). Only ever one of these steps, so a
// speed wobble does not repaint the map.
var MODE_ZOOM = { walk: 17, bike: 16, car: 15 }, FAST_MS = 20, SLOW_MS = 15;
var _speed = null, _fast = false, _lastFixT = 0, _prevAlong = null;
function navZoom(d) {
  var base = MODE_ZOOM[d.mode] || 17;
  if (d.mode === 'car' && _speed != null) {
    _fast = _fast ? _speed > SLOW_MS : _speed > FAST_MS;
    if (_fast) return 14;
  }
  return base;
}

// Keep you in the free band between the banner and the bottom row; move the
// map only when you drift ~40 px, so most fixes repaint nothing.
function followYou(env, sn, force) {
  var s = env.state, L = A.layout();
  if (!L) return;
  // Heading-up: you sit low, the road ahead fills the screen above you.
  var c = centreFor(env, sn.lat, sn.lon, rotation(env) ? 0.72 : 0.5);
  if (force || Math.abs(s.cx - c[0]) > 40 || Math.abs(s.cy - c[1]) > 40) {
    s.cx = c[0]; s.cy = c[1];
    A.sync(s);
  }
}

// The map centre (world px) that puts lat/lon at `at` (0 top .. 1 bottom) of
// the free band between the banner and the bottom row, in the turned view.
function centreFor(env, lat, lon, at) {
  var s = env.state, L = A.layout(), r = rotation(env);
  var tx = A.lon2x(lon, s.zoom), ty = A.lat2y(lat, s.zoom);
  if (!L) return [tx, ty];
  var top = bannerBottom(env, L);
  var d = top + (L.controlY - top) * at - (L.mapTop + L.mapH / 2);
  return [tx + d * Math.sin(r), ty - d * Math.cos(r)];
}

// Heading-up: the map turns so the way you are going points up. The heading
// is your direction over the next 30 m of route (stepped: the last 30 m into
// the turn shown), in 15° steps with a 10° dead band so a wobbling fix or a
// slightly bent street does not repaint the whole e-ink map.
var ROT_STEP = Math.PI / 12, ROT_HOLD = Math.PI / 18;
var _rotNow = 0;
function updateRotation(env) {
  var d = dir(env);
  if (!d || d.phase !== 'nav' || !_route || env.state.dirNorthUp) { _rotNow = 0; return; }
  var h;
  if (_snap) h = R.bearing(R.pointAt(_route, _snap.along - 5), R.pointAt(_route, _snap.along + 30));
  else {
    var at = _route.steps[Math.max(1, Math.min(d.step, _route.steps.length - 1))].along;
    h = R.bearing(R.pointAt(_route, at - 30), R.pointAt(_route, at));
  }
  // Driving faster than ~30 mph, 30° steps: a bendy road would otherwise
  // turn (and fully repaint) the e-ink map on every curve.
  var fast = d.mode === 'car' && _speed != null && _speed > 13;
  var step = fast ? ROT_STEP * 2 : ROT_STEP, hold = fast ? ROT_HOLD * 2 : ROT_HOLD;
  var q = Math.round(h / step) * step;
  var diff = Math.abs(((h - _rotNow) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI);
  if (diff > hold) _rotNow = q;
}
function rotation(env) {
  var d = dir(env);
  return d && d.phase === 'nav' && _route && !env.state.dirNorthUp ? _rotNow : 0;
}

function frameStep(env) {
  var d = dir(env), s = env.state;
  if (!_route || !d) return;
  var st = _route.steps[Math.max(0, Math.min(d.step, _route.steps.length - 1))];
  s.zoom = MODE_ZOOM[d.mode] || 17;
  updateRotation(env);
  var c = centreFor(env, st.lat, st.lon, 0.5);
  s.cx = c[0]; s.cy = c[1];
  A.sync(s);
}

// How far the free band's middle (between the banner and the bottom row)
// sits below the map's middle; centring a point there keeps it in view.


// Fit the whole route into the band the Overview plates leave free.
function fit(env) {
  if (!_route) return false;
  var b = _route.bbox, L = A.layout();
  if (!L) return false;   // first frame: no layout yet, try again next frame
  var K = L.btnSz;
  var top = L.mapTop + GAP + K + GAP + chipH(env) + PAD * 2;
  var bot = L.controlY - K - GAP - PAD;
  A.fitBox(env, b, top, bot, 40);
  return true;
}

// Overview with the steps sheet up: fit the route into the map band above it
// (the plain fit put most of it under the sheet).
function fitAboveSheet(env, d) {
  var L = A.layout();
  if (!_route || !L || d.phase !== 'overview') return;
  A.fitBox(env, _route.bbox, L.mapTop + GAP + L.btnSz + GAP, sheetRows(env, L).sheetY - GAP, 30);
}

function chipH(env) { return Math.max(56, Math.round(mapBtn(env) * 0.75)); }
function mapBtn(env) { var L = A.layout(); return L ? L.btnSz : 72; }

// ---- drawing -----------------------------------------------------------

// The route in the map area: white casing, ink ahead, gray behind you.
function drawLine(ctx, env, s, w, h, top) {
  var d = dir(env);
  if (!d || !_route) return;
  var line = _route.line, n = line.length / 2;
  var pts = new Float32Array(n * 2);
  // Through the map's toScreen: turned with the tiles when heading-up.
  function P(lat, lon) { var p = A.toScreen(lat, lon, s, w, h); return [p.x, p.y + top]; }
  for (var i = 0; i < n; i++) {
    var q = P(line[2 * i], line[2 * i + 1]);
    pts[2 * i] = q[0]; pts[2 * i + 1] = q[1];
  }
  ctx.save();
  ctx.setLineJoin('round'); ctx.setLineCap('round');
  var cut = _snap ? _snap.seg + 1 : 0;
  // Thick enough to read over a dense downtown basemap.
  ctx.setColor('#FFFFFF'); ctx.setLineWidth(16); ctx.strokePolyline(pts, false);
  if (cut > 0) {
    ctx.setColor('#9A9A9A'); ctx.setLineWidth(8);
    ctx.strokePolyline(pts.subarray(0, Math.min(n, cut + 1) * 2), false);
  }
  ctx.setColor('#000000'); ctx.setLineWidth(10);
  var ahead = pts.subarray(Math.max(0, cut - 1) * 2);
  if (_snap && cut > 0) {
    ahead = new Float32Array(ahead);
    var sp = P(_snap.lat, _snap.lon);
    ahead[0] = sp[0]; ahead[1] = sp[1];
  }
  if (ahead.length >= 4) ctx.strokePolyline(ahead, false);
  // Stepped: ring the turn being shown.
  if (d.phase === 'nav' && !isLive(d)) {
    var st = _route.steps[d.step];
    if (st) {
      ctx.setLineWidth(4);
      var sq = P(st.lat, st.lon);
      ctx.drawCircle(sq[0], sq[1], 20);
    }
  }
  // Origin dot (Overview) or you (Live).
  if (_snap) {
    // The arrow points where the route goes next, as drawn (turned or not).
    var y0p = P(_snap.lat, _snap.lon), ah = R.pointAt(_route, _snap.along + 15), y1p = P(ah.lat, ah.lon);
    drawYou(ctx, y0p[0], y0p[1], Math.atan2(y1p[1] - y0p[1], y1p[0] - y0p[0]));
  } else if (d.phase === 'overview') {
    var x0 = pts[0], y0 = pts[1];
    ctx.setColor('#000000'); ctx.fillCircle(x0, y0, 11);
    ctx.setColor('#FFFFFF'); ctx.fillCircle(x0, y0, 7);
    ctx.setColor('#000000'); ctx.fillCircle(x0, y0, 4);
  }
  ctx.restore();
}


function drawYou(ctx, x, y, th) {
  var s = 16;
  function pt(r, a) { return [x + Math.cos(th + a) * r, y + Math.sin(th + a) * r]; }
  ctx.setColor('#FFFFFF'); ctx.fillCircle(x, y, s + 5);
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.drawCircle(x, y, s + 5); ctx.setLineWidth(1);
  var t = pt(s, 0), l = pt(s, 2.5), m = pt(s * 0.35, Math.PI), r = pt(s, -2.5);
  ctx.fillPolygon([t[0], t[1], l[0], l[1], m[0], m[1], r[0], r[1]]);
}

// Maneuver arrow in an s x s box at (x, y), in `color`.
function arrow(ctx, turn, x, y, s, color) {
  var cx = x + s / 2, lw = Math.max(3, Math.round(s / 8)), hd = s * 0.22;
  ctx.save();
  ctx.setColor(color);
  ctx.setLineCap('butt'); ctx.setLineJoin('miter');
  ctx.setLineWidth(lw);
  if (turn === 'arrive') {
    var cy = y + s * 0.4;
    ctx.fillCircle(cx, cy, s * 0.22);
    ctx.fillPolygon([cx - s * 0.17, cy + s * 0.12, cx + s * 0.17, cy + s * 0.12, cx, y + s * 0.92]);
    ctx.setColor(color === '#000000' ? '#FFFFFF' : '#000000');
    ctx.fillCircle(cx, cy, s * 0.08);
  } else if (turn === 'start' || turn === 'straight') {
    ctx.drawLine(cx, y + s * 0.92, cx, y + s * 0.3);
    ctx.fillPolygon([cx - hd, y + s * 0.32, cx + hd, y + s * 0.32, cx, y + s * 0.08]);
  } else if (turn === 'uturn' || turn === 'roundabout') {
    var r = s * 0.2, bx = cx + r, top = y + s * 0.38;
    ctx.drawLine(bx, y + s * 0.92, bx, top);
    ctx.strokePolyline(turn === 'uturn'
      ? [bx, top, bx - r * 0.3, top - r * 0.8, cx - r * 0.7, top - r, cx - r, top]
      : [bx, top, cx, top - r * 1.1, cx - r * 1.2, top, cx, top + r * 1.1, bx, top], false);
    var hx = turn === 'uturn' ? cx - r : bx;
    ctx.fillPolygon([hx - hd, top, hx + hd, top, hx, top + hd * 1.3]);
  } else {
    var dir_ = turn.indexOf('left') >= 0 ? -1 : 1, slight = turn.indexOf('slight') === 0;
    var sharp = turn.indexOf('sharp') === 0;
    var sx = cx - dir_ * s * 0.14, sy = y + s * 0.5;
    ctx.drawLine(sx, y + s * 0.95, sx, sy);
    if (slight || sharp) {
      var ux = dir_ * 0.69, uy = slight ? -0.72 : 0.72;
      var ex = sx + ux * s * 0.36, ey = sy + uy * s * 0.36;
      ctx.drawLine(sx, sy + (slight ? lw / 2 : -lw / 2), ex, ey);
      ctx.fillPolygon([ex + ux * hd * 1.3, ey + uy * hd * 1.3,
                       ex - uy * hd, ey + ux * hd, ex + uy * hd, ey - ux * hd]);
    } else {
      var tx = sx + dir_ * s * 0.3;
      ctx.drawLine(sx - dir_ * lw / 2, sy, tx, sy);
      ctx.fillPolygon([tx, sy - hd, tx, sy + hd, tx + dir_ * hd * 1.2, sy]);
    }
  }
  ctx.restore();
}

// The finger is down on this rect: draw it pressed (stdlib buttons invert
// by themselves; these hand-drawn hit areas must do it too).
function held(env, x, y, w, h, id) {
  return (typeof pressing === 'function' && pressing(env, x, y, w, h)) ||
         (typeof pressedId === 'function' && pressedId(env, id));
}
var PRESS_FILL = '#C8C8C8';   // pressed rows and plates: decoration, text stays ink

function plate(ctx, x, y, w, h) {
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
}

function twoLines(ctx, x, y, w, h, big, small) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.title, 'bold');
  var bm = ctx.measureText('Ag');
  ctx.setFont(FONT.small);
  var sm = ctx.measureText('Ag');
  var ty = y + Math.round((h - bm.height - sm.height - 4) / 2);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(big, x + GAP * 2, ty, w - GAP * 3);
  ctx.setFont(FONT.small);
  if (small) ctx.fillText(small, x + GAP * 2, ty + bm.height + 4, w - GAP * 3);
}

function clock(ms) {
  var t = new Date(ms), h = t.getHours(), m = ('0' + t.getMinutes()).slice(-2);
  return ((h + 11) % 12 + 1) + ':' + m + (h < 12 ? ' AM' : ' PM');
}

function remaining() {
  if (!_route) return { time: 0, dist: 0 };
  var along = _snap ? _snap.along : 0;
  var left = Math.max(0, _route.dist - along);
  return { dist: left, time: _route.time * (_route.dist ? left / _route.dist : 0) };
}

// Distance to the turn, coarsened so a fix only repaints when the number a
// glance would read changes.
function toTurn(d) {
  if (!_snap || !_route) return null;
  var m = _route.steps[d.step].along - _snap.along;
  var q = m >= 1000 ? 100 : m >= 200 ? 50 : 10;
  return Math.max(0, Math.round(m / q) * q);
}

function overlays(ctx, env, s, L) {
  var d = dir(env);
  if (!d) return false;
  if (d.sheet) { drawSheet(ctx, env, d, L); return true; }
  if (d.phase === 'arrived') drawArrived(ctx, env, d, L);
  else if (d.phase === 'nav' && _route) drawNav(ctx, env, d, L);
  else drawOverview(ctx, env, d, L);
  return true;
}

function drawOverview(ctx, env, d, L) {
  var W = env.w, K = L.btnSz, I = L.inset, y = L.mapTop + GAP;
  // The stdlib Back id: the runtime's Back path (backPressed -> back()),
  // so it acts at once like Back anywhere else.
  A.floatIcon(ctx, env, 'back', I, y, K, K, 'back_btn');
  // From / To, with a swap key on its right.
  var fx = I + K + GAP, fw = W - I - fx, sw = Math.round(K * 0.8), rowH = K / 2;
  plate(ctx, fx, y, fw, K);
  ctx.fillRect(fx + 40, y + rowH - 1, fw - 40 - sw, RULE);
  ctx.fillRect(fx + fw - sw, y, RULE, K);
  ctx.fillCircle(fx + 20, y + rowH / 2, 8);
  ctx.setColor('#FFFFFF'); ctx.fillCircle(fx + 20, y + rowH / 2, 4); ctx.setColor('#000000');
  A.pinGlyph(ctx, fx + 20, y + rowH * 1.5 + 10);
  ctx.setColor('#000000');
  ctx.setFont(FONT.body);
  var tw = fw - 48 - sw - GAP;
  ctx.fillText(fromLabel(d), fx + 40, y + (rowH - 20) / 2, tw);
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(d.to.name, fx + 40, y + rowH + (rowH - 20) / 2, tw);
  var scx = fx + fw - sw / 2, scy = y + K / 2, a = 13, hd = 7;
  var swapHeld = d.from && held(env, fx + fw - sw, y, sw, K, 'dir_swap');
  if (swapHeld) { ctx.fillRect(fx + fw - sw, y, sw, K); ctx.setColor('#FFFFFF'); }
  ctx.setLineWidth(3);
  ctx.drawLine(scx - 7, scy + a, scx - 7, scy - a + 4);
  ctx.fillPolygon([scx - 7 - hd, scy - a + 6, scx - 7 + hd, scy - a + 6, scx - 7, scy - a - 4]);
  ctx.drawLine(scx + 7, scy - a, scx + 7, scy + a - 4);
  ctx.fillPolygon([scx + 7 - hd, scy + a - 6, scx + 7 + hd, scy + a - 6, scx + 7, scy + a + 4]);
  ctx.setLineWidth(1);
  ctx.setColor('#000000');
  if (d.from) registerHitZone(env, fx + fw - sw, y, sw, K, 'dir_swap');
  y += K + GAP;

  // Mode chips, each with its time.
  var ch = chipH(env), n = R.MODES.length, cw = Math.floor((W - 2 * I - GAP * (n - 1)) / n);
  for (var i = 0; i < n; i++) {
    var m = R.MODES[i], cx = I + i * (cw + GAP), active = m === d.mode;
    var on = active !== held(env, cx, y, cw, ch, 'dir_mode_' + m);   // drawn inverted (selected xor pressed)
    var t = active ? (_route || _lastTimes[m]) : (d.from && _times[R.key(d.from, d.to, m)]) || _lastTimes[m];
    ctx.setColor(on ? '#000000' : '#FFFFFF'); ctx.fillRect(cx, y, cw, ch);
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(cx, y, cw, ch); ctx.setLineWidth(1);
    ctx.setColor(on ? '#FFFFFF' : '#000000');
    ctx.setFont(FONT.small);
    var lm = ctx.measureText(MODE_LABEL[m]);
    var tt = !t ? '...' : t.none ? t.none : R.fmtTime(t.time);
    ctx.setFont(FONT.body, 'bold');
    var tm = ctx.measureText(tt);
    var ty = y + (ch - lm.height - tm.height - 2) / 2;
    ctx.setFont(FONT.small); ctx.fillText(MODE_LABEL[m], cx + (cw - lm.width) / 2, ty);
    ctx.setFont(FONT.body, 'bold'); ctx.fillText(tt, cx + (cw - tm.width) / 2, ty + lm.height + 2);
    ctx.setColor('#000000');
    registerHitZone(env, cx, y, cw, ch, 'dir_mode_' + m);
  }

  // Bottom: summary + Start, Steps above Start.
  var by = L.controlY, stw = Math.max(Math.round(K * 2), 150), pw = W - 2 * I - stw - GAP;
  plate(ctx, I, by, pw, K);
  var big, small;
  if (_route) {
    big = R.fmtTime(_route.time) + '  ·  ' + R.fmtDist(_route.dist);
    small = safetyLine() || 'arrive ' + clock(Date.now() + _route.time * 1000) + via();
  } else if (_err) { big = 'No route'; small = _err; }
  else { big = d.from ? 'Finding route...' : 'Finding you...'; small = ''; }
  twoLines(ctx, I, by, pw, K, big, small);
  // Start and Steps register their zones from the first frame, route or not
  // (their handlers wait for the route): a zone layer a canvas adds on a
  // later redraw was not tappable on the phone, so Start never answered when
  // the route arrived after the first draw (a link / modal box opening).
  A.floatBtn(ctx, env, _startWhenReady ? 'Starting...' : 'Start', W - I - stw, by, stw, K, 'dir_start', { filled: !!_route });
  A.floatIcon(ctx, env, 'menu', W - I - K, by - GAP - K, K, K, 'dir_steps');
}

// What the risk layer did to this route, or '' when it changed nothing.
function safetyLine() {
  var sf = _route && _route.safety;
  if (!sf) return '';
  var f = sf.fastest;
  if (!sf.isFastest) {
    // The pick's own count first: "Safer: 2 hotspots · fastest 37 min (9)".
    return 'Safer: ' + (sf.hot ? sf.hot + ' hotspot' + (sf.hot > 1 ? 's' : '') : 'no hotspots') +
           ' · fastest ' + R.fmtTime(f.time) + (f.hot ? ' (' + f.hot + ')' : '');
  }
  return sf.hot ? '⚠ ' + sf.hot + ' hotspot' + (sf.hot > 1 ? 's' : '') + ' on route' + via() : '';
}

// "via <longest street>": what tells two routes apart.
function via() {
  var best = null;
  for (var i = 0; i < _route.steps.length; i++) {
    var st = _route.steps[i];
    if (st.street && st.turn !== 'arrive' && (!best || st.dist > best.dist)) best = st;
  }
  return best ? ' · via ' + best.street : '';
}

function banner(ctx, env, d, L) {
  var W = env.w, I = L.inset, x = I, y = L.mapTop + GAP, w = W - 2 * I;
  if (_rerouting || (_err && d.phase === 'nav')) {
    // Off route: say so while the new route loads (the old line stays).
    ctx.setColor('#000000'); ctx.fillRect(x, y, w, 104);
    ctx.setColor('#FFFFFF');
    ctx.setFont(30, 'bold'); ctx.fillText(_rerouting ? 'Rerouting...' : 'Can\'t reroute', x + PAD, y + 20, w - PAD * 2);
    ctx.setFont(FONT.body);
    ctx.fillText(_rerouting ? 'You left the route' : _err, x + PAD, y + 62, w - PAD * 2);
    ctx.setColor('#000000');
    return y + 104;
  }
  var steps = _route.steps, st = steps[d.step], live = isLive(d);
  var tt = toTurn(d);   // null in the frame a new route lands (no snap yet)
  var arrived = live && tt != null && d.step === steps.length - 1 && tt <= ARRIVE_M;
  var bh = 104, nx = steps[d.step + 1], th = nx && !arrived ? 44 : 0;
  ctx.setColor('#000000'); ctx.fillRect(x, y, w, bh);
  arrow(ctx, arrived ? 'arrive' : st.turn, x + GAP, y + 10, 84, '#FFFFFF');
  var tx = x + GAP + 84 + PAD, tw = x + w - tx - GAP;
  var dist = arrived ? 'Arrived' : live ? R.fmtDist(toTurn(d)) : R.fmtDist(steps[d.step - 1] ? steps[d.step - 1].dist : 0);
  ctx.setColor('#FFFFFF');
  ctx.setFont(34, 'bold'); ctx.fillText(dist, tx, y + 8, tw);
  ctx.setFont(FONT.small); ctx.fillText(arrived ? 'at' : st.verb, tx, y + 50, tw);
  ctx.setFont(FONT.title, 'bold'); ctx.fillText(arrived ? d.to.name : (st.street || ' '), tx, y + 70, tw);
  if (th) {
    ctx.setColor('#FFFFFF'); ctx.fillRect(x, y + bh, w, th);
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, bh + th); ctx.setLineWidth(1);
    ctx.setFont(FONT.body); ctx.fillText('Then', x + GAP * 2, y + bh + 11);
    arrow(ctx, nx.turn, x + GAP * 2 + 50, y + bh + 6, 32, '#000000');
    ctx.setFont(FONT.body, 'bold');
    var nt = nx.turn === 'arrive' ? d.to.name : (nx.street || nx.verb);
    ctx.fillText(nt + (nx.dist ? '  ·  ' + R.fmtDist(nx.dist) : ''), x + GAP * 2 + 94, y + bh + 11, w - 110);
  }
  ctx.setColor('#000000');
  return y + bh + th;
}

// Compass key: a needle pointing to north as the map is drawn. Tap: north
// up / heading-up (env.state.dirNorthUp, kept across trips).
function compass(ctx, env, x, y, s, rot) {
  plate(ctx, x, y, s, s);
  var inv = held(env, x, y, s, s, 'dir_compass'), ink = inv ? '#FFFFFF' : '#000000', paper = inv ? '#000000' : '#FFFFFF';
  if (inv) ctx.fillRect(x, y, s, s);
  var cx = x + s / 2, cy = y + s / 2 + 4, r = s * 0.3, a = -rot - Math.PI / 2;
  var tip = [cx + Math.cos(a) * r, cy + Math.sin(a) * r], tail = [cx - Math.cos(a) * r, cy - Math.sin(a) * r];
  var w = [Math.cos(a + Math.PI / 2) * 7, Math.sin(a + Math.PI / 2) * 7];
  ctx.setColor(ink);
  ctx.fillPolygon([tip[0], tip[1], cx + w[0], cy + w[1], cx - w[0], cy - w[1]]);
  ctx.setLineWidth(2);
  ctx.strokePolyline([tail[0], tail[1], cx + w[0], cy + w[1], cx - w[0], cy - w[1], tail[0], tail[1]], true);
  ctx.setLineWidth(1);
  ctx.setFont(FONT.small, 'bold');
  var nx = cx + Math.cos(a) * (r + 6), ny = cy + Math.sin(a) * (r + 6), tm = ctx.measureText('N');
  ctx.setColor(paper); ctx.fillCircle(nx, ny, 9);
  ctx.setColor(ink); ctx.fillText('N', nx - tm.width / 2, ny - tm.height / 2);
  ctx.setColor('#000000');
  registerHitZone(env, x, y, s, s, 'dir_compass');
}

// Arrived: a card over the lower map. Done ends the trip; when it came from
// another screen (d.back) it goes back there too. Map keeps the map.
function drawArrived(ctx, env, d, L) {
  var W = env.w, H = env.h, K = L.btnSz, I = L.inset, cardH = K + 150;
  var y = L.controlY + K - cardH;
  ctx.setColor('#FFFFFF'); ctx.fillRect(0, y, W, H - y);
  ctx.setColor('#000000'); ctx.fillRect(0, y, W, RULE);
  arrow(ctx, 'arrive', PAD, y + PAD, 56, '#000000');
  var tx = PAD + 72, tw = W - tx - PAD;
  ctx.setFont(26, 'bold'); ctx.fillText('You have arrived', tx, y + PAD, tw);
  ctx.setFont(FONT.body); ctx.fillText(d.to.name, tx, y + PAD + 36, tw);
  var last = _route && _route.steps[_route.steps.length - 1];
  if (_route) {
    ctx.setFont(FONT.small);
    ctx.fillText(R.fmtDist(_route.dist) + ' · ' + R.fmtTime(_route.time) + (last && last.street ? ' · ' + last.street : ''), tx, y + PAD + 62, tw);
  }
  var by = L.controlY;
  if (d.back) {
    var bw = Math.floor((W - 2 * I - GAP) / 2);
    A.floatBtn(ctx, env, 'Map', I, by, bw, K, 'dir_arrived_map');
    A.floatBtn(ctx, env, 'Done', I + bw + GAP, by, W - 2 * I - bw - GAP, K, 'dir_done', { filled: true });
  } else {
    A.floatBtn(ctx, env, 'Done', I, by, W - 2 * I, K, 'dir_done', { filled: true });
  }
}

// The leg to the shown turn crosses a hot cell: say so under the banner,
// with the street the route keeps to. Cached per route + step.
var _caution = { k: '', hit: '' };
function legCaution(env, d) {
  var k = _routeKey + '#' + d.step;
  if (_caution.k === k) return _caution.hit;
  _caution.k = k; _caution.hit = '';
  if (env.state.riskOn === false || !risk.hasData(env) || !_route.steps[d.step]) return '';
  var night = risk.isNight(), a = _route.steps[d.step - 1] ? _route.steps[d.step - 1].along : 0;
  var b = _route.steps[d.step].along;
  for (var m = a; m <= b; m += 30) {
    var p = R.pointAt(_route, m), c = risk.keyAt(env, p.lat, p.lon).key;
    if (risk.score(env, c, d.mode, night) >= risk.AVOID) {
      var on = _route.steps[d.step - 1] && _route.steps[d.step - 1].street;
      _caution.hit = '⚠ Busy area ahead' + (on ? ' · stay on ' + on : '');
      break;
    }
  }
  return _caution.hit;
}

function cautionNote(ctx, env, d, x, y, w) {
  var t = legCaution(env, d);
  if (!t) return;
  ctx.setFont(FONT.body, 'bold');
  var h = FONT.body + GAP * 2, tw = Math.min(w, ctx.measureText(t).width + PAD * 2);
  plate(ctx, x, y, tw, h);
  ctx.setColor('#000000');
  ctx.fillText(t, x + PAD, y + GAP, tw - PAD * 2);
}

function bannerBottom(env, L) { return L.mapTop + GAP + 104 + 44; }

function drawNav(ctx, env, d, L) {
  var W = env.w, K = L.btnSz, I = L.inset, by = L.controlY;
  var bb = banner(ctx, env, d, L);
  compass(ctx, env, W - I - K, bb + GAP, K, rotation(env));
  cautionNote(ctx, env, d, I, bb + GAP, W - 2 * I - K - GAP);
  var live = isLive(d), n = _route.steps.length;
  if (live) {
    // No End key next to Steps (one stray tap ended the trip): End trip
    // lives in the Steps sheet, Back goes to Overview.
    var left = remaining();
    var pw = W - 2 * I - (K + GAP);
    plate(ctx, I, by, pw, K);
    if (held(env, I, by, pw, K, 'dir_plate')) { ctx.setColor(PRESS_FILL); ctx.fillRect(I + RULE, by + RULE, pw - 2 * RULE, K - 2 * RULE); }
    twoLines(ctx, I, by, pw, K, R.fmtTime(left.time) + ' · ' + R.fmtDist(left.dist),
             'arrive ' + clock(Date.now() + left.time * 1000));
    registerHitZone(env, I, by, pw, K, 'dir_plate');
    A.floatIcon(ctx, env, 'menu', W - I - K, by, K, K, 'dir_steps');
    if (!d.follow) A.floatBtn(ctx, env, 'Locate', W - I - L.locateW, by - GAP - K, L.locateW, K, 'dir_recenter');
    return;
  }
  var px = I + K + GAP, pw2 = W - 2 * I - 3 * (K + GAP);
  A.floatIcon(ctx, env, 'chevron_left', I, by, K, K, d.step > 1 ? 'dir_prev' : null);
  plate(ctx, px, by, pw2, K);
  if (held(env, px, by, pw2, K, 'dir_plate')) { ctx.setColor(PRESS_FILL); ctx.fillRect(px + RULE, by + RULE, pw2 - 2 * RULE, K - 2 * RULE); }
  var why = d.manual && gpsGood() ? 'Locate to follow GPS'
          : (A.gps().valid ? 'GPS ±' + R.fmtDist(A.gps().acc || 0) + ', waiting' : 'Waiting for GPS') + ' · ▶ next turn';
  twoLines(ctx, px, by, pw2, K, 'Step ' + d.step + ' of ' + (n - 1), why);
  registerHitZone(env, px, by, pw2, K, 'dir_plate');
  A.floatIcon(ctx, env, 'chevron_right', px + pw2 + GAP, by, K, K, d.step < n - 1 ? 'dir_next' : null);
  A.floatIcon(ctx, env, 'menu', W - I - K, by, K, K, 'dir_steps');
  if (d.manual && gpsGood()) A.floatBtn(ctx, env, 'Locate', W - I - L.locateW, by - GAP - K, L.locateW, K, 'dir_recenter');
}

// The steps as a paged sheet over the lower map. Tapping a row shows that
// turn in Navigate (stepped).
function sheetRows(env, L) {
  var sheetY = Math.round(env.h * 0.38), K = L.btnSz;
  var listY = sheetY + 76 + RULE, footY = L.controlY;
  return { sheetY: sheetY, listY: listY, rowH: 60, per: Math.max(1, Math.floor((footY - GAP - listY) / 60)) };
}

function drawSheet(ctx, env, d, L) {
  var W = env.w, H = env.h, K = L.btnSz, I = L.inset;
  var g = sheetRows(env, L), steps = _route ? _route.steps : [];
  A.floatIcon(ctx, env, 'back', I, L.mapTop + GAP, K, K, 'back_btn');
  ctx.setColor('#FFFFFF'); ctx.fillRect(0, g.sheetY, W, H - g.sheetY);
  ctx.setColor('#000000'); ctx.fillRect(0, g.sheetY, W, RULE);
  ctx.fillRect(W / 2 - 30, g.sheetY + 8, 60, 5);
  var x = PAD, w = W - PAD * 2;
  // A labelled way back to the map: the drag bar alone did not read as one,
  // and the floating Back looked like it would leave the map.
  var mw = 104, mh = 56, my = g.sheetY + 12;
  A.floatBtn(ctx, env, 'Map', W - I - mw, my, mw, mh, 'dir_sheet_close');
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(_route ? MODE_LABEL[d.mode] + ' ' + R.fmtTime(_route.time) + ' · ' + R.fmtDist(_route.dist) : 'No route',
               x, my + (mh - FONT.title) / 2, W - I - mw - GAP - x);
  ctx.fillRect(x, g.listY - RULE, w, RULE);
  var pages = Math.max(1, Math.ceil(steps.length / g.per));
  var page = Math.min(d.page, pages - 1);
  for (var r = 0; r < g.per; r++) {
    var i = page * g.per + r, st = steps[i];
    if (!st) break;
    var ry = g.listY + r * g.rowH;
    if (i > 0 && held(env, 0, ry, W, g.rowH, 'dir_row_' + i)) { ctx.setColor(PRESS_FILL); ctx.fillRect(0, ry, W, g.rowH - RULE); ctx.setColor('#000000'); }
    arrow(ctx, st.turn, x, ry + 9, 42, '#000000');
    ctx.setFont(FONT.small);
    ctx.fillText(st.turn === 'arrive' ? 'Arrive at' : st.verb, x + 58, ry + 7, w - 140);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(st.turn === 'arrive' ? d.to.name : (st.street || ' '), x + 58, ry + 27, w - 140);
    ctx.setFont(FONT.body);
    if (st.dist) { var dm = ctx.measureText(R.fmtDist(st.dist)).width; ctx.fillText(R.fmtDist(st.dist), x + w - dm, ry + 19); }
    if (d.phase === 'nav' && i === d.step) ctx.fillRect(x - GAP, ry + 6, 4, g.rowH - 12);
    ctx.fillRect(x + 58, ry + g.rowH - RULE, w - 58, RULE);
    if (i > 0) registerHitZone(env, 0, ry, W, g.rowH, 'dir_row_' + i);
  }
  var fy = L.controlY;
  A.floatIcon(ctx, env, 'chevron_left', I, fy, K, K, page > 0 ? 'dir_sheet_prev' : null);
  ctx.setFont(FONT.body, 'bold');
  var pg = (page + 1) + '/' + pages, pm = ctx.measureText(pg).width, gapW = 96;
  ctx.fillText(pg, I + K + (gapW - pm) / 2, fy + (K - 22) / 2);
  A.floatIcon(ctx, env, 'chevron_right', I + K + gapW, fy, K, K, page < pages - 1 ? 'dir_sheet_next' : null);
  var bx = I + 2 * K + gapW + GAP;
  if (d.phase === 'overview') A.floatBtn(ctx, env, 'Start', bx, fy, W - I - bx, K, _route ? 'dir_start' : null, { filled: !!_route });
  else A.floatBtn(ctx, env, 'End trip', bx, fy, W - I - bx, K, 'dir_end');
}

// ---- input ---------------------------------------------------------------

// Back: sheet -> its screen, Navigate -> Overview, Overview -> plain map.
// Embedded (a modal opened for directions), Back from Overview closes the
// modal too: a bare map left behind there is a dead end.
function back(env) {
  var d = dir(env);
  if (d.sheet) { d.sheet = false; if (d.phase === 'overview') d.fitted = false; }
  else if (d.phase === 'arrived') { stop(env); if (d.back || isEmbedded(env)) return true; }
  else if (d.phase === 'nav') { d.phase = 'overview'; d.fitted = false; _snap = null; env.timer(5000); }
  // Overview: a trip opened from another screen (event, SMS, a box) leaves
  // with Back, like any screen; one started here on the map stops and stays.
  else { var out = d.back || isEmbedded(env); stop(env); if (out) return true; }
  bump();
  return claimed();
}

// Overview -> Navigate (the Start key, or the route landing after Start was
// pressed while it loaded).
var _startWhenReady = false;
function startNav(env, d) {
  var s = env.state;
  _startWhenReady = false;
  d.phase = 'nav'; d.sheet = false; d.step = 1; d.follow = true; d.manual = false; _offN = 0;
  _lastPoll = 0;
  _speed = null; _fast = false; _prevAlong = null; _lastFixT = 0;
  s.zoom = navZoom(d);
  env.timer(POLL_MS);
  A.requestLocation(env);
  // A trip that starts somewhere else (from= param, a sample): GPS would see
  // you off route and re-route from where you are. Step through it instead.
  var g0 = A.gps();
  if (d.from && !d.from.me && !(gpsGood() && R.metres(g0.lat, g0.lon, d.from.lat, d.from.lon) < AWAY_M)) {
    d.manual = true;
  }
  if (!gpsGood() || d.manual) frameStep(env);
  bump();
}

// Returns undefined when directions has nothing to say about this event.
function input(env, ev) {
  var d = dir(env), s = env.state, inp = env.input || {}, hit = inp.hit;
  if (!d) return undefined;
  if (hit === 'dir_exit' && d.phase === 'overview' && !d.sheet && isEmbedded(env)) {
    stop(env); env.back(); return true;
  }
  if (hit === 'dir_exit' || hit === 'dir_sheet_close') return back(env);
  if (hit === 'dir_end' || hit === 'dir_arrived_map') { stop(env); return true; }
  if (hit === 'dir_done') {
    var goBack = d.back || isEmbedded(env);
    stop(env);
    if (goBack) env.back();
    return true;
  }
  if (hit === 'dir_swap' && d.from) {
    var f = d.from; d.from = d.to; d.to = f; d.fitted = false; bump(); return true;
  }
  if (hit && hit.indexOf('dir_mode_') === 0) {
    d.mode = hit.slice(9); s.dirMode = d.mode; d.fitted = false; d.page = 0; bump(); return true;
  }
  // Start while the route is still loading: start as soon as it lands.
  if (hit === 'dir_start' && !_route) { _startWhenReady = true; bump(); return true; }
  if (hit === 'dir_start') { startNav(env, d); return true; }
  // The trip plate opens Steps too; its own id so a press lights only it
  // (press feedback goes by the held finger's zone id).
  if (hit === 'dir_plate') hit = 'dir_steps';
  if (hit === 'dir_steps' && !_route) return true;
  if (hit === 'dir_steps') {
    d.sheet = true; d.page = d.phase === 'nav' ? Math.floor(d.step / sheetRows(env, A.layout()).per) : 0;
    fitAboveSheet(env, d);
    bump(); return true;
  }
  if (hit === 'dir_sheet_prev') { d.page = Math.max(0, d.page - 1); bump(); return true; }
  if (hit === 'dir_sheet_next') { d.page++; bump(); return true; }
  if (hit && hit.indexOf('dir_row_') === 0 && _route) {
    d.step = Math.max(1, Math.min(_route.steps.length - 1, +hit.slice(8)));
    d.phase = 'nav'; d.manual = true; d.sheet = false;
    env.timer(POLL_MS);
    frameStep(env); bump(); return true;
  }
  if ((hit === 'dir_prev' || hit === 'dir_next') && _route) {
    d.step = Math.max(1, Math.min(_route.steps.length - 1, d.step + (hit === 'dir_next' ? 1 : -1)));
    if (gpsGood()) d.manual = true;
    frameStep(env); bump(); return true;
  }
  if (hit === 'dir_compass') {
    s.dirNorthUp = !s.dirNorthUp;
    updateRotation(env);
    if (_snap && d.follow) { var c0 = centreFor(env, _snap.lat, _snap.lon, rotation(env) ? 0.72 : 0.5); s.cx = c0[0]; s.cy = c0[1]; A.sync(s); }
    else if (!_snap) frameStep(env);
    bump(); return true;
  }
  if (hit === 'dir_recenter') {
    d.manual = false; d.follow = true;
    if (_snap) followYou(env, _snap);
    bump(); return true;
  }
  // Sheet open: the map under it does nothing.
  if (d.sheet && hit) return true;
  // Panning in Live stops following until Locate.
  if (d.phase === 'nav' && ev && (ev.kind === 'drag' || ev.kind === 'dragend' || ev.kind === 'pinch')) {
    if (d.follow) { d.follow = false; bump(); }
  }
  return undefined;
}

// What the map's canvases depend on.
function lineDeps(env) {
  var d = dir(env);
  // Only what the line shows: the route, the stepped turn ring, where the
  // gray part ends. UI-only changes (_rev) must not repaint the whole map.
  return d ? [_routeKey, d.phase, d.step, d.manual, _snap ? _snap.seg : -1,
              _snap ? Math.round(_snap.along / 25) : 0] : 0;
}

function uiDeps(env) {
  var d = dir(env);
  if (!d) return 0;
  return [_rev, _routeKey, _err, _rerouting, rotation(env), d.phase, d.mode, d.sheet, d.page, d.step, d.manual, d.follow,
          isLive(d), _snap ? R.fmtDist(toTurn(d)) : '', d.from ? fromLabel(d) : '', d.phase === 'nav' && !isLive(d) && A.gps().valid ? Math.round((A.gps().acc || 0) / 10) : -1, _snap ? Math.round(remaining().time / 60) : 0, !!d.from,
          Math.floor(Date.now() / 60000)];
}

module.exports = {
  bind: bind, active: active, to: to, rotation: rotation, leave: leave, start: start, stop: stop, frame: frame, fit: fit,
  drawLine: drawLine, overlays: overlays, input: input, back: back,
  lineDeps: lineDeps, uiDeps: uiDeps, isNav: function (env) { var d = dir(env); return !!d && d.phase === 'nav'; }
};
