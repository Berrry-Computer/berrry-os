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
    // No origin yet (no fix, or no location permission): show where the
    // trip goes, not whatever the map was on (a pin dropped zoomed out left
    // the whole Bay Area on screen behind "Finding you").
    if (!d.toShown) d.toShown = showTo(env, d);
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
    s.cy = A.lat2y(d.to.lat, s.zoom);
    if (L0) s.cy += L0.viewTop + L0.viewH / 2 - (L0.mapTop + GAP + geo(env, L0).K + arrivedTop(env, L0)) / 2;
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
  var drift = uiPx(env, 40);
  if (force || Math.abs(s.cx - c[0]) > drift || Math.abs(s.cy - c[1]) > drift) {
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
  var d = top + (geo(env, L).barY - top) * at - (L.viewTop + L.viewH / 2);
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

// ---- sizes ---------------------------------------------------------------
// Every row, key and gap comes from the UI scale (uiPx: dp at this screen's
// density), and every text row from its font's line height, so nothing is
// sized in raw px: on the A142 (scale 2.625) the old 36 px rows held 47 px
// text. Touch hosts (L.touch: no keyboard, LCD) get the touch sizes (56 dp
// main keys, 48 dp secondary ones, never under the touch minimum) and the
// Round 4 look of the map's own floating keys and the camera's: square keys
// on an opaque plate with a plain 2px edge, black = on / primary. Key hosts
// (MP01, Kindle) keep their L.btnSz row and RULE-edged plates.

var ACCENT = '#1A73E8';      // LCD only: the route line and you (map drawing)

function lineH(size) { return Math.ceil(size * 1.2); }
function colorUI(env) { return !!(env.screen && env.screen.eink === false); }

// The shared geometry, per frame (no ctx: fit() and the camera need it too).
function geo(env, L) {
  var t = !!L.touch, tmin = Math.max(72, uiMinTouchPx(env));
  var g = { t: t, I: L.inset };
  g.K = t ? Math.max(tmin, uiPx(env, 56)) : L.btnSz;      // main keys and buttons
  g.S = t ? Math.max(tmin, uiPx(env, 48)) : L.btnSz;      // secondary keys
  g.p = t ? uiPx(env, 10) : Math.round(GAP / 2);          // a text row's own padding
  g.tmin = tmin;
  g.top = L.mapTop + GAP;
  // From / to: two text rows, never under the key beside them.
  g.rowH = Math.max(t ? 0 : Math.round(L.btnSz / 2), lineH(FONT.body) + 2 * g.p);
  g.fieldH = Math.max(g.K, 2 * g.rowH);
  g.chipY = g.top + g.fieldH + GAP;
  // Touch: one-line joined keys ("Walk 33 min"); keys: two lines.
  g.chipH = t ? g.S : Math.max(chipH(env), lineH(FONT.small) + lineH(FONT.body) + 2 + 2 * g.p);
  g.panelBottom = g.chipY + g.chipH;
  // The bottom bar: a two-line plate (time, then a detail line) and keys.
  g.bottom = L.controlY + L.btnSz;
  g.barH = Math.max(g.K, lineH(FONT.title) + lineH(FONT.small) + 4 + 2 * g.p);
  g.barY = g.bottom - g.barH;
  return g;
}

// The edge of a plate or key: 2px (scaled) on touch, RULE on key hosts.
function edge(env, g) { return g.t ? uiLine(env, 2) : RULE; }

// A plate: opaque white with an ink edge, square.
function card(ctx, env, g, x, y, w, h) {
  var lw = edge(env, g);
  ctx.setColor(THEME.ink); ctx.fillRect(x, y, w, h);
  ctx.setColor(THEME.bg); ctx.fillRect(x + lw, y + lw, w - 2 * lw, h - 2 * lw);
  ctx.setColor(THEME.ink);
}

function plate(ctx, x, y, w, h) {
  ctx.setColor(THEME.bg); ctx.fillRect(x, y, w, h);
  ctx.setColor(THEME.ink); ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
}

// Text with its middle at cy (real metrics), cut to maxW with an ellipsis.
function textMid(ctx, text, x, cy, maxW) {
  var m = ctx.measureText(text);
  ctx.fillText(text, x, Math.round(cy - m.height / 2), maxW);
  return m;
}

// An icon key: on touch the map's square floating key (opaque plate, 2px
// edge, 24 dp glyph, inverted while held; a dead key's glyph is gray), the
// map's key-host floating key otherwise.
function key(ctx, env, g, icon, x, y, d, id) {
  if (!g.t) { A.floatIcon(ctx, env, icon, x, y, d, d, id); return; }
  var lw = uiLine(env, 2), on = !!id && held(env, x, y, d, d, id);
  ctx.setColor(THEME.ink); ctx.fillRect(x, y, d, d);
  if (!on) { ctx.setColor(THEME.bg); ctx.fillRect(x + lw, y + lw, d - 2 * lw, d - 2 * lw); }
  ctx.setColor(on ? THEME.bg : id ? THEME.ink : '#9A9A9A');
  var gs = uiPx(env, 24);
  drawIcon(ctx, icon, Math.round(x + (d - gs) / 2), Math.round(y + (d - gs) / 2), gs, gs);
  ctx.setColor(THEME.ink);
  if (id) registerHitZone(env, x, y, d, d, id);
}

// A labelled button: the stdlib's Round 4 key (2px edge, black = primary,
// bold label) on an opaque plate so it reads over the map.
function button(ctx, env, g, label, x, y, w, h, id, filled) {
  if (!g.t) { A.floatBtn(ctx, env, label, x, y, w, h, id, { filled: filled }); return; }
  ctx.setColor(THEME.bg); ctx.fillRect(x, y, w, h);
  ctx.setColor(THEME.ink);
  drawButton(ctx, env, label, x, y, w, h, id, { size: FONT.body, filled: !!filled, bold: true });
  ctx.setColor(THEME.ink);
}

// A button wide enough for its label at body size (and at least minW).
function buttonW(ctx, label, minW) {
  ctx.setFont(FONT.body, 'bold');
  return Math.max(minW, Math.ceil(ctx.measureText(label).width) + PAD * 2);
}

// The destination pin, its tip at (x, tip).
function pinAt(ctx, env, x, tip) {
  var r = uiPx(env, 7), cy = tip - uiPx(env, 12), w = uiPx(env, 5);
  ctx.setColor(THEME.ink);
  ctx.fillCircle(x, cy, r);
  ctx.fillPolygon([x - w, cy + uiPx(env, 3), x + w, cy + uiPx(env, 3), x, tip]);
  ctx.setColor(THEME.bg); ctx.fillCircle(x, cy, uiPx(env, 3));
  ctx.setColor(THEME.ink);
}

// The origin: a ring with a dot.
function originAt(ctx, env, x, y) {
  ctx.setColor(THEME.ink); ctx.fillCircle(x, y, uiPx(env, 8));
  ctx.setColor(THEME.bg); ctx.fillCircle(x, y, uiPx(env, 4));
  ctx.setColor(THEME.ink);
}

// ---- framing ---------------------------------------------------------------

// Fit the whole route into the band the Overview plates leave free.
function fit(env) {
  if (!_route) return false;
  var L = A.layout();
  if (!L) return false;   // first frame: no layout yet, try again next frame
  var g = geo(env, L);
  A.fitBox(env, _route.bbox, g.panelBottom + PAD, g.barY - GAP - g.S - PAD, uiPx(env, 40));
  return true;
}

// No origin yet: the destination and ~400 m around it, in the same band.
function showTo(env, d) {
  var L = A.layout();
  if (!L || !d.to) return false;
  var g = geo(env, L), e = 0.002, k = 1 / Math.max(0.2, Math.cos(d.to.lat * Math.PI / 180));
  A.fitBox(env, { minLat: d.to.lat - e, maxLat: d.to.lat + e, minLon: d.to.lon - e * k, maxLon: d.to.lon + e * k },
           g.panelBottom + PAD, g.barY - GAP - g.S - PAD, uiPx(env, 40));
  return true;
}

// Overview with the steps sheet up: fit the route into the map band above it
// (the plain fit put most of it under the sheet).
function fitAboveSheet(env, d) {
  var L = A.layout();
  if (!_route || !L || d.phase !== 'overview') return;
  var g = geo(env, L);
  A.fitBox(env, _route.bbox, g.top + g.K + GAP, sheetRows(env, L).sheetY - GAP, uiPx(env, 30));
}

function chipH(env) { return Math.max(56, Math.round(mapBtn(env) * 0.75)); }
function mapBtn(env) { var L = A.layout(); return L ? L.btnSz : 72; }

// ---- drawing -----------------------------------------------------------

// The route in the map area: white casing, ink (LCD: blue) ahead, gray
// behind you. Widths in dp, never thinner than the 600x800 panel's.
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
  ctx.setColor(THEME.bg); ctx.setLineWidth(Math.max(16, uiPx(env, 9))); ctx.strokePolyline(pts, false);
  if (cut > 0) {
    ctx.setColor('#9A9A9A'); ctx.setLineWidth(Math.max(8, uiPx(env, 4)));
    ctx.strokePolyline(pts.subarray(0, Math.min(n, cut + 1) * 2), false);
  }
  ctx.setColor(colorUI(env) ? ACCENT : THEME.ink); ctx.setLineWidth(Math.max(10, uiPx(env, 6)));
  var ahead = pts.subarray(Math.max(0, cut - 1) * 2);
  if (_snap && cut > 0) {
    ahead = new Float32Array(ahead);
    var sp = P(_snap.lat, _snap.lon);
    ahead[0] = sp[0]; ahead[1] = sp[1];
  }
  if (ahead.length >= 4) ctx.strokePolyline(ahead, false);
  ctx.setColor(THEME.ink);
  // Stepped: ring the turn being shown.
  if (d.phase === 'nav' && !isLive(d)) {
    var st = _route.steps[d.step];
    if (st) {
      ctx.setLineWidth(uiLine(env, 4));
      var sq = P(st.lat, st.lon);
      ctx.drawCircle(sq[0], sq[1], uiPx(env, 20));
    }
  }
  // Origin dot (Overview) or you (Live).
  if (_snap) {
    // The arrow points where the route goes next, as drawn (turned or not).
    var y0p = P(_snap.lat, _snap.lon), ah = R.pointAt(_route, _snap.along + 15), y1p = P(ah.lat, ah.lon);
    drawYou(ctx, env, y0p[0], y0p[1], Math.atan2(y1p[1] - y0p[1], y1p[0] - y0p[0]));
  } else if (d.phase === 'overview') {
    var x0 = pts[0], y0 = pts[1];
    ctx.setColor(THEME.ink); ctx.fillCircle(x0, y0, uiPx(env, 11));
    ctx.setColor(THEME.bg); ctx.fillCircle(x0, y0, uiPx(env, 7));
    ctx.setColor(colorUI(env) ? ACCENT : THEME.ink); ctx.fillCircle(x0, y0, uiPx(env, 4));
  }
  ctx.restore();
}


function drawYou(ctx, env, x, y, th) {
  var s = uiPx(env, 16);
  function pt(r, a) { return [x + Math.cos(th + a) * r, y + Math.sin(th + a) * r]; }
  ctx.setColor(THEME.bg); ctx.fillCircle(x, y, s + uiPx(env, 5));
  ctx.setColor(THEME.ink); ctx.setLineWidth(uiLine(env, 2)); ctx.drawCircle(x, y, s + uiPx(env, 5)); ctx.setLineWidth(1);
  if (colorUI(env)) ctx.setColor(ACCENT);
  var t = pt(s, 0), l = pt(s, 2.5), m = pt(s * 0.35, Math.PI), r = pt(s, -2.5);
  ctx.fillPolygon([t[0], t[1], l[0], l[1], m[0], m[1], r[0], r[1]]);
  ctx.setColor(THEME.ink);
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

// A bold line over a small one, the pair centred in (y, h), cut to w.
function twoLines(ctx, x, y, w, h, big, small) {
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.title, 'bold');
  var bm = ctx.measureText('Ag');
  ctx.setFont(FONT.small);
  var sm = ctx.measureText('Ag'), gap = small ? 4 : 0;
  var ty = y + Math.round((h - bm.height - (small ? sm.height + gap : 0)) / 2);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(big, x + GAP * 2, ty, w - GAP * 4);
  ctx.setFont(FONT.small);
  if (small) ctx.fillText(small, x + GAP * 2, ty + bm.height + gap, w - GAP * 4);
}

// The bottom plate: two lines, pressable (id), rounded on touch.
function barPlate(ctx, env, g, x, y, w, h, id, big, small) {
  card(ctx, env, g, x, y, w, h);
  if (id && held(env, x, y, w, h, id)) {
    var lw = edge(env, g);
    ctx.setColor(PRESS_FILL); ctx.fillRect(x + lw, y + lw, w - 2 * lw, h - 2 * lw);
  }
  twoLines(ctx, x, y, w, h, big, small);
  if (id) registerHitZone(env, x, y, w, h, id);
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
  var g = geo(env, L);
  if (d.sheet) { drawSheet(ctx, env, d, L, g); return true; }
  if (d.phase === 'arrived') drawArrived(ctx, env, d, L, g);
  else if (d.phase === 'nav' && _route) drawNav(ctx, env, d, L, g);
  else drawOverview(ctx, env, d, L, g);
  return true;
}

// Why there is no origin: the provider's error once it gave one.
function locError() {
  var e = A.gpsErr ? A.gpsErr() : '';
  if (!e) return '';
  return /permission|denied/i.test(e) ? 'Location permission off' : 'Location unavailable';
}

function drawOverview(ctx, env, d, L, g) {
  var W = env.w, K = g.K, I = g.I, y = g.top;
  // The stdlib Back id: the runtime's Back path (backPressed -> back()),
  // so it acts at once like Back anywhere else.
  key(ctx, env, g, 'back', I, y, K, 'back_btn');
  // From / To, with a swap key on its right.
  var fx = I + K + GAP, fw = W - I - fx, fh = g.fieldH, rowH = g.rowH;
  var ry = y + Math.round((fh - 2 * rowH) / 2);       // the two rows, centred
  var sw = g.t ? g.S : Math.round(K * 0.8), sx = fx + fw - sw - (g.t ? uiPx(env, 4) : 0);
  var iw = uiPx(env, 40), tx = fx + (g.t ? Math.round(iw * 1.1) : iw), tw = sx - GAP - tx;
  card(ctx, env, g, fx, y, fw, fh);
  // Between the rows: ink on e-ink, a light rule on LCD (decoration only).
  ctx.setColor(g.t && colorUI(env) ? '#C8C8C8' : THEME.ink);
  var rl = g.t ? uiLine(env, 1) : RULE;
  ctx.fillRect(tx, ry + rowH - Math.floor(rl / 2), sx - tx, rl);
  ctx.setColor(THEME.ink);
  if (!g.t) ctx.fillRect(sx, y, RULE, fh);
  var icx = fx + Math.round(iw / 2) + (g.t ? uiPx(env, 4) : 0);
  originAt(ctx, env, icx, ry + rowH / 2);
  pinAt(ctx, env, icx, ry + rowH * 1.5 + uiPx(env, 10));
  var le = !d.from ? locError() : '';
  ctx.setFont(FONT.body);
  textMid(ctx, le || fromLabel(d), tx, ry + rowH / 2, tw);
  ctx.setFont(FONT.body, 'bold');
  textMid(ctx, d.to.name, tx, ry + rowH * 1.5, tw);
  // Swap: two arrows, 26 dp tall.
  var scx = sx + sw / 2, scy = y + fh / 2, a = uiPx(env, 13), hd = uiPx(env, 7), o = uiPx(env, 7);
  var swapHeld = d.from && held(env, sx, y, sw, fh, 'dir_swap');
  if (swapHeld) {
    ctx.fillRect(sx, y, sw, fh);
    ctx.setColor(THEME.bg);
  } else if (!d.from) ctx.setColor('#9A9A9A');
  ctx.setLineWidth(uiLine(env, 3));
  ctx.drawLine(scx - o, scy + a, scx - o, scy - a + uiPx(env, 4));
  ctx.fillPolygon([scx - o - hd, scy - a + uiPx(env, 6), scx - o + hd, scy - a + uiPx(env, 6), scx - o, scy - a - uiPx(env, 4)]);
  ctx.drawLine(scx + o, scy - a, scx + o, scy + a - uiPx(env, 4));
  ctx.fillPolygon([scx + o - hd, scy + a - uiPx(env, 6), scx + o + hd, scy + a - uiPx(env, 6), scx + o, scy + a + uiPx(env, 4)]);
  ctx.setLineWidth(1);
  ctx.setColor(THEME.ink);
  if (d.from) registerHitZone(env, sx, y, sw, fh, 'dir_swap');

  // Mode chips, each with its time.
  drawChips(ctx, env, d, g, W);

  // Bottom: summary + Start, Steps above Start.
  var by = g.barY, bh = g.barH;
  var stLabel = _startWhenReady ? 'Starting...' : 'Start';
  var stw = Math.min(Math.round((W - 2 * I) * 0.45), buttonW(ctx, 'Starting...', Math.max(Math.round(K * 2), 150)));
  var pw = W - 2 * I - stw - GAP;
  var big, small;
  if (_route) {
    big = R.fmtTime(_route.time) + '  ·  ' + R.fmtDist(_route.dist);
    small = safetyLine() || 'arrive ' + clock(Date.now() + _route.time * 1000) + via();
  } else if (_err) { big = 'No route'; small = _err; }
  else if (d.from) { big = 'Finding route...'; small = ''; }
  else { big = 'Finding you...'; small = le ? 'Turn on location' : ''; }
  barPlate(ctx, env, g, I, by, pw, bh, null, big, small);
  // Start and Steps register their zones from the first frame, route or not
  // (their handlers wait for the route): a zone layer a canvas adds on a
  // later redraw was not tappable on the phone, so Start never answered when
  // the route arrived after the first draw (a link / modal box opening).
  button(ctx, env, g, stLabel, W - I - stw, by + Math.round((bh - K) / 2), stw, K, 'dir_start', !!_route);
  key(ctx, env, g, 'menu', W - I - g.S, by - GAP - g.S, g.S, 'dir_steps');
}

// Walk / Bike / Car with their times. Touch: one-line pills; keys: two-line
// boxes, label over time.
function chipTime(d, m) {
  var t = m === d.mode ? (_route || _lastTimes[m]) : (d.from && _times[R.key(d.from, d.to, m)]) || _lastTimes[m];
  return !t ? '...' : t.none ? t.none : R.fmtTime(t.time);
}

function drawChips(ctx, env, d, g, W) {
  var I = g.I, y = g.chipY, ch = g.chipH, n = R.MODES.length;
  if (g.t) {
    // Touch: joined keys, the header-tab look (drawSegmented), the mode on;
    // one font for all three, shrunk until the longest fits.
    var labels = [], ids = [], sel = 0, tw = Math.floor((W - 2 * I) / n) - 2 * GAP, fs = FONT.body;
    for (var k = 0; k < n; k++) {
      labels.push(MODE_LABEL[R.MODES[k]] + ' ' + chipTime(d, R.MODES[k]));
      ids.push('dir_mode_' + R.MODES[k]);
      if (R.MODES[k] === d.mode) sel = k;
    }
    for (; fs > FONT.tiny; fs -= 2) {
      ctx.setFont(fs, 'bold');
      var fits = true;
      for (k = 0; k < n; k++) if (ctx.measureText(labels[k]).width > tw) fits = false;
      if (fits) break;
    }
    ctx.setColor(THEME.bg); ctx.fillRect(I, y, W - 2 * I, ch);
    ctx.setColor(THEME.ink);
    drawSegmented(ctx, env, labels, I, y, W - 2 * I, ch, sel, ids, { size: fs });
    ctx.setColor(THEME.ink);
    return;
  }
  var cw = Math.floor((W - 2 * I - GAP * (n - 1)) / n), lw = RULE;
  for (var i = 0; i < n; i++) {
    var m = R.MODES[i], cx = I + i * (cw + GAP), active = m === d.mode;
    var on = active !== held(env, cx, y, cw, ch, 'dir_mode_' + m);   // drawn inverted (selected xor pressed)
    var tt = chipTime(d, m);
    var fill = on ? THEME.ink : THEME.bg;
    var ink = on ? '#FFFFFF' : '#000000';
    {
      ctx.setColor(fill); ctx.fillRect(cx, y, cw, ch);
      ctx.setColor(THEME.ink); ctx.setLineWidth(lw); ctx.strokeRect(cx, y, cw, ch); ctx.setLineWidth(1);
      ctx.setColor(ink);
      ctx.setFont(FONT.small);
      var lm2 = ctx.measureText(MODE_LABEL[m]);
      ctx.setFont(FONT.body, 'bold');
      var tm = ctx.measureText(tt);
      var ty = y + Math.round((ch - lm2.height - tm.height - 2) / 2);
      ctx.setFont(FONT.small); ctx.fillText(MODE_LABEL[m], cx + Math.round((cw - lm2.width) / 2), ty);
      ctx.setFont(FONT.body, 'bold'); ctx.fillText(tt, cx + Math.max(GAP, Math.round((cw - tm.width) / 2)), ty + lm2.height + 2, cw - 2 * GAP);
    }
    ctx.setColor(THEME.ink);
    registerHitZone(env, cx, y, cw, ch, 'dir_mode_' + m);
  }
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

// The turn banner's sizes: distance 34 dp bold, the verb small, the street
// title; the "Then" strip under it. All three lines fit the banner.
function bannerGeo(env, L) {
  var g = geo(env, L), big = uiPx(env, 34);
  var bh = Math.max(uiPx(env, 104), lineH(big) + lineH(FONT.small) + lineH(FONT.title) + GAP);
  var th = Math.max(uiPx(env, 44), lineH(FONT.body) + 2 * g.p);
  return { g: g, big: big, bh: bh, th: th, gap: g.t ? Math.round(GAP / 2) : 0, arrow: Math.min(uiPx(env, 84), bh - 2 * GAP) };
}

function banner(ctx, env, d, L) {
  var b = bannerGeo(env, L), g = b.g;
  var W = env.w, I = g.I, x = I, y = g.top, w = W - 2 * I, bh = b.bh;
  function slab(h) { ctx.setColor(THEME.ink); ctx.fillRect(x, y, w, h); }
  if (_rerouting || (_err && d.phase === 'nav')) {
    // Off route: say so while the new route loads (the old line stays).
    slab(bh);
    ctx.setColor('#FFFFFF');
    var f1 = uiPx(env, 30), h1 = lineH(f1), h2 = lineH(FONT.body), ty = y + Math.round((bh - h1 - h2 - GAP) / 2);
    ctx.setFont(f1, 'bold'); ctx.fillText(_rerouting ? 'Rerouting...' : 'Can\'t reroute', x + PAD, ty, w - PAD * 2);
    ctx.setFont(FONT.body);
    ctx.fillText(_rerouting ? 'You left the route' : _err, x + PAD, ty + h1 + GAP, w - PAD * 2);
    ctx.setColor(THEME.ink);
    return y + bh;
  }
  var steps = _route.steps, st = steps[d.step], live = isLive(d);
  var tt = toTurn(d);   // null in the frame a new route lands (no snap yet)
  var arrived = live && tt != null && d.step === steps.length - 1 && tt <= ARRIVE_M;
  var nx = steps[d.step + 1], th = nx && !arrived ? b.th : 0;
  slab(bh);
  var as = b.arrow;
  arrow(ctx, arrived ? 'arrive' : st.turn, x + GAP, y + Math.round((bh - as) / 2), as, '#FFFFFF');
  var tx = x + GAP + as + PAD, tw = x + w - tx - GAP;
  var dist = arrived ? 'Arrived' : live ? R.fmtDist(toTurn(d)) : R.fmtDist(steps[d.step - 1] ? steps[d.step - 1].dist : 0);
  var h1b = lineH(b.big), h2b = lineH(FONT.small), h3b = lineH(FONT.title);
  var ty0 = y + Math.round((bh - h1b - h2b - h3b) / 2);
  ctx.setColor('#FFFFFF');
  ctx.setFont(b.big, 'bold'); ctx.fillText(dist, tx, ty0, tw);
  ctx.setFont(FONT.small); ctx.fillText(arrived ? 'at' : st.verb, tx, ty0 + h1b, tw);
  ctx.setFont(FONT.title, 'bold'); ctx.fillText(arrived ? d.to.name : (st.street || ' '), tx, ty0 + h1b + h2b, tw);
  if (th) {
    // "Then <arrow> <street> · <dist>": attached under the banner on key
    // hosts, its own rounded strip on touch.
    var sy = y + bh + b.gap, nt = nx.turn === 'arrive' ? d.to.name : (nx.street || nx.verb);
    var na = Math.min(uiPx(env, 32), th - GAP), cy = sy + th / 2;
    if (g.t) card(ctx, env, g, x, sy, w, th);
    else {
      ctx.setColor(THEME.bg); ctx.fillRect(x, sy, w, th);
      ctx.setColor(THEME.ink); ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, bh + th); ctx.setLineWidth(1);
    }
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.body);
    var thm = textMid(ctx, 'Then', x + GAP * 2, cy, w);
    var ax = x + GAP * 2 + thm.width + GAP;
    arrow(ctx, nx.turn, ax, Math.round(cy - na / 2), na, '#000000');
    ctx.setFont(FONT.body, 'bold');
    var ntx = ax + na + GAP;
    textMid(ctx, nt + (nx.dist ? '  ·  ' + R.fmtDist(nx.dist) : ''), ntx, cy, x + w - GAP * 2 - ntx);
  }
  ctx.setColor(THEME.ink);
  return y + bh + (th ? b.gap + th : 0);
}

// Compass key: a needle pointing to north as the map is drawn. Tap: north
// up / heading-up (env.state.dirNorthUp, kept across trips).
function compass(ctx, env, g, x, y, s, rot) {
  var inv = held(env, x, y, s, s, 'dir_compass'), ink = inv ? '#FFFFFF' : '#000000', paper = inv ? '#000000' : '#FFFFFF';
  card(ctx, env, g, x, y, s, s);
  if (inv) ctx.fillRect(x, y, s, s);
  var cx = x + s / 2, cy = y + s / 2 + uiPx(env, 4), r = Math.min(s * (g.t ? 0.24 : 0.3), uiPx(env, 22)), a = -rot - Math.PI / 2;
  var tip = [cx + Math.cos(a) * r, cy + Math.sin(a) * r], tail = [cx - Math.cos(a) * r, cy - Math.sin(a) * r];
  var hw = uiPx(env, 7), w = [Math.cos(a + Math.PI / 2) * hw, Math.sin(a + Math.PI / 2) * hw];
  ctx.setColor(ink);
  ctx.fillPolygon([tip[0], tip[1], cx + w[0], cy + w[1], cx - w[0], cy - w[1]]);
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokePolyline([tail[0], tail[1], cx + w[0], cy + w[1], cx - w[0], cy - w[1], tail[0], tail[1]], true);
  ctx.setLineWidth(1);
  ctx.setFont(FONT.small, 'bold');
  var nx = cx + Math.cos(a) * (r + uiPx(env, 6)), ny = cy + Math.sin(a) * (r + uiPx(env, 6)), tm = ctx.measureText('N');
  ctx.setColor(paper); ctx.fillCircle(nx, ny, Math.max(uiPx(env, 9), Math.ceil(tm.height / 2)));
  ctx.setColor(ink); ctx.fillText('N', nx - tm.width / 2, ny - tm.height / 2);
  ctx.setColor(THEME.ink);
  registerHitZone(env, x, y, s, s, 'dir_compass');
}

// The arrived card: arrow + three lines, then the Done row at the bottom.
function arrivedTop(env, L) {
  var g = geo(env, L), as = uiPx(env, 56);
  var text = lineH(uiPx(env, 26)) + lineH(FONT.body) + lineH(FONT.small) + GAP;
  return g.bottom - g.K - PAD * 2 - Math.max(as, text) - PAD;
}

// Arrived: a card over the lower map. Done ends the trip; when it came from
// another screen (d.back) it goes back there too. Map keeps the map.
function drawArrived(ctx, env, d, L, g) {
  var W = env.w, H = env.h, K = g.K, I = g.I, y = arrivedTop(env, L);
  key(ctx, env, g, 'back', I, g.top, K, 'back_btn');
  sheetBg(ctx, env, g, y, W, H);
  var as = uiPx(env, 56), ty = y + PAD;
  arrow(ctx, 'arrive', PAD, ty, as, '#000000');
  var tx = PAD + as + uiPx(env, 16), tw = W - tx - PAD, f1 = uiPx(env, 26);
  ctx.setColor(THEME.ink);
  ctx.setFont(f1, 'bold'); ctx.fillText('You have arrived', tx, ty, tw);
  ty += lineH(f1) + Math.round(GAP / 2);
  ctx.setFont(FONT.body); ctx.fillText(d.to.name, tx, ty, tw);
  ty += lineH(FONT.body) + Math.round(GAP / 2);
  var last = _route && _route.steps[_route.steps.length - 1];
  if (_route) {
    ctx.setFont(FONT.small);
    ctx.fillText(R.fmtDist(_route.dist) + ' · ' + R.fmtTime(_route.time) + (last && last.street ? ' · ' + last.street : ''), tx, ty, tw);
  }
  var by = g.bottom - K;
  if (d.back) {
    var bw = Math.floor((W - 2 * I - GAP) / 2);
    button(ctx, env, g, 'Map', I, by, bw, K, 'dir_arrived_map', false);
    button(ctx, env, g, 'Done', I + bw + GAP, by, W - 2 * I - bw - GAP, K, 'dir_done', true);
  } else {
    button(ctx, env, g, 'Done', I, by, W - 2 * I, K, 'dir_done', true);
  }
}

// The white sheet from y down, a rule on top.
function sheetBg(ctx, env, g, y, W, H) {
  ctx.setColor(THEME.bg); ctx.fillRect(0, y, W, H - y);
  ctx.setColor(THEME.ink); ctx.fillRect(0, y, W, RULE);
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

function cautionNote(ctx, env, g, d, x, y, w) {
  var t = legCaution(env, d);
  if (!t) return;
  ctx.setFont(FONT.body, 'bold');
  var h = lineH(FONT.body) + GAP * 2, tw = Math.min(w, ctx.measureText(t).width + PAD * 2);
  card(ctx, env, g, x, y, tw, h);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.body, 'bold');
  textMid(ctx, t, x + PAD, y + h / 2, tw - PAD * 2);
}

function bannerBottom(env, L) {
  var b = bannerGeo(env, L);
  return b.g.top + b.bh + b.gap + b.th;
}

function drawNav(ctx, env, d, L, g) {
  var W = env.w, S = g.S, I = g.I, by = g.barY, bh = g.barH;
  var bb = banner(ctx, env, d, L);
  // Back (to Overview) under the banner, left: without a back_btn of its own
  // the screen got the stdlib's fallback key drawn over the banner.
  key(ctx, env, g, 'back', I, bb + GAP, S, 'back_btn');
  compass(ctx, env, g, W - I - S, bb + GAP, S, rotation(env));
  cautionNote(ctx, env, g, d, I + S + GAP, bb + GAP, W - 2 * I - 2 * (S + GAP));
  var live = isLive(d), n = _route.steps.length, ky = by + Math.round((bh - S) / 2);
  // Locate over the keys, right: a pill on touch.
  var locW = g.t ? buttonW(ctx, 'Locate', S * 2) : L.locateW;
  if (live) {
    // No End key next to Steps (one stray tap ended the trip): End trip
    // lives in the Steps sheet, Back goes to Overview.
    var left = remaining();
    var pw = W - 2 * I - (S + GAP);
    barPlate(ctx, env, g, I, by, pw, bh, 'dir_plate', R.fmtTime(left.time) + ' · ' + R.fmtDist(left.dist),
             'arrive ' + clock(Date.now() + left.time * 1000));
    key(ctx, env, g, 'menu', W - I - S, ky, S, 'dir_steps');
    if (!d.follow) button(ctx, env, g, 'Locate', W - I - locW, by - GAP - S, locW, S, 'dir_recenter', false);
    return;
  }
  var px = I + S + GAP, pw2 = W - 2 * I - 3 * (S + GAP);
  key(ctx, env, g, 'chevron_left', I, ky, S, d.step > 1 ? 'dir_prev' : null);
  var why = d.manual && gpsGood() ? 'Locate to follow GPS'
          : (A.gps().valid ? 'GPS ±' + R.fmtDist(A.gps().acc || 0) + ', waiting' : 'Waiting for GPS') + ' · ▶ next turn';
  barPlate(ctx, env, g, px, by, pw2, bh, 'dir_plate', 'Step ' + d.step + ' of ' + (n - 1), why);
  key(ctx, env, g, 'chevron_right', px + pw2 + GAP, ky, S, d.step < n - 1 ? 'dir_next' : null);
  key(ctx, env, g, 'menu', W - I - S, ky, S, 'dir_steps');
  if (d.manual && gpsGood()) button(ctx, env, g, 'Locate', W - I - locW, by - GAP - S, locW, S, 'dir_recenter', false);
}

// The steps as a paged sheet over the lower map. Tapping a row shows that
// turn in Navigate (stepped). Rows fit a verb over a street at their fonts,
// and are a touch target on touch hosts.
function sheetRows(env, L) {
  var g = geo(env, L), sheetY = Math.round(env.h * 0.38);
  var mh = g.t ? g.S : Math.max(56, FONT.body + PAD);   // the Map button (drawButton's own minimum)
  var headH = uiPx(env, 12) + mh + GAP;
  var listY = sheetY + headH + RULE, footY = g.bottom - g.K;
  var rowH = Math.max(60, g.t ? g.tmin : 0, lineH(FONT.small) + lineH(FONT.body) + 2 * g.p + GAP);
  return { sheetY: sheetY, mapH: mh, listY: listY, footY: footY, rowH: rowH,
           per: Math.max(1, Math.floor((footY - GAP - listY) / rowH)) };
}

function drawSheet(ctx, env, d, L, g) {
  var W = env.w, H = env.h, K = g.K, S = g.S, I = g.I;
  var sr = sheetRows(env, L), steps = _route ? _route.steps : [];
  key(ctx, env, g, 'back', I, g.top, K, 'back_btn');
  sheetBg(ctx, env, g, sr.sheetY, W, H);
  // The drag bar.
  var hw = uiPx(env, 30), hh = Math.max(4, uiPx(env, 4));
  ctx.setColor(THEME.ink);
  ctx.fillRect(Math.round(W / 2 - hw), sr.sheetY + uiPx(env, 6), 2 * hw, hh);
  ctx.setColor(THEME.ink);
  var x = PAD, w = W - PAD * 2;
  // A labelled way back to the map: the drag bar alone did not read as one,
  // and the floating Back looked like it would leave the map.
  var mh = sr.mapH, mw = buttonW(ctx, 'Map', uiPx(env, 104)), my = sr.sheetY + uiPx(env, 12);
  button(ctx, env, g, 'Map', W - I - mw, my, mw, mh, 'dir_sheet_close', false);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.title, 'bold');
  textMid(ctx, _route ? MODE_LABEL[d.mode] + ' ' + R.fmtTime(_route.time) + ' · ' + R.fmtDist(_route.dist) : 'No route',
          x, my + mh / 2, W - I - mw - GAP - x);
  ctx.fillRect(x, sr.listY - RULE, w, RULE);
  var pages = Math.max(1, Math.ceil(steps.length / sr.per));
  var page = Math.min(d.page, pages - 1), rowH = sr.rowH;
  var as = Math.min(uiPx(env, 42), rowH - 2 * g.p), cx = x + as + uiPx(env, 16);
  var rl = g.t ? uiLine(env, 1) : RULE;
  for (var r = 0; r < sr.per; r++) {
    var i = page * sr.per + r, st = steps[i];
    if (!st) break;
    var ry = sr.listY + r * rowH, mid = ry + (rowH - rl) / 2;
    if (i > 0 && held(env, 0, ry, W, rowH, 'dir_row_' + i)) { ctx.setColor(PRESS_FILL); ctx.fillRect(0, ry, W, rowH - rl); ctx.setColor(THEME.ink); }
    arrow(ctx, st.turn, x, Math.round(mid - as / 2), as, '#000000');
    ctx.setFont(FONT.body);
    var ds = st.dist ? R.fmtDist(st.dist) : '', dw = ds ? ctx.measureText(ds).width : 0;
    if (ds) textMid(ctx, ds, x + w - dw, mid, dw + 1);
    var tw = x + w - cx - (dw ? dw + GAP * 2 : 0);
    var h1 = lineH(FONT.small), h2 = lineH(FONT.body), ty = Math.round(mid - (h1 + h2) / 2);
    ctx.setFont(FONT.small);
    ctx.fillText(st.turn === 'arrive' ? 'Arrive at' : st.verb, cx, ty, tw);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(st.turn === 'arrive' ? d.to.name : (st.street || ' '), cx, ty + h1, tw);
    if (d.phase === 'nav' && i === d.step) ctx.fillRect(x - GAP, ry + GAP, uiLine(env, 4), rowH - 2 * GAP);
    ctx.setColor(g.t && colorUI(env) ? '#C8C8C8' : THEME.ink);
    ctx.fillRect(cx, ry + rowH - rl, x + w - cx, rl);
    ctx.setColor(THEME.ink);
    if (i > 0) registerHitZone(env, 0, ry, W, rowH, 'dir_row_' + i);
  }
  // Footer: < page > and Start / End trip.
  var fy = sr.footY, ky = fy + Math.round((K - S) / 2);
  key(ctx, env, g, 'chevron_left', I, ky, S, page > 0 ? 'dir_sheet_prev' : null);
  ctx.setFont(FONT.body, 'bold');
  var pg = (page + 1) + '/' + pages, pm = ctx.measureText(pg).width;
  var gapW = Math.max(uiPx(env, 96), Math.ceil(pm) + GAP * 2);
  ctx.setColor(THEME.ink);
  textMid(ctx, pg, Math.round(I + S + (gapW - pm) / 2), fy + K / 2, gapW);
  key(ctx, env, g, 'chevron_right', I + S + gapW, ky, S, page < pages - 1 ? 'dir_sheet_next' : null);
  var bx = I + 2 * S + gapW + GAP;
  if (d.phase === 'overview') button(ctx, env, g, 'Start', bx, fy, W - I - bx, K, _route ? 'dir_start' : null, !!_route);
  else button(ctx, env, g, 'End trip', bx, fy, W - I - bx, K, 'dir_end', false);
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
          locError(), isLive(d), _snap ? R.fmtDist(toTurn(d)) : '', d.from ? fromLabel(d) : '', d.phase === 'nav' && !isLive(d) && A.gps().valid ? Math.round((A.gps().acc || 0) / 10) : -1, _snap ? Math.round(remaining().time / 60) : 0, !!d.from,
          Math.floor(Date.now() / 60000)];
}

module.exports = {
  bind: bind, active: active, to: to, rotation: rotation, leave: leave, start: start, stop: stop, frame: frame, fit: fit,
  drawLine: drawLine, overlays: overlays, input: input, back: back,
  lineDeps: lineDeps, uiDeps: uiDeps, isNav: function (env) { var d = dir(env); return !!d && d.phase === 'nav'; }
};
