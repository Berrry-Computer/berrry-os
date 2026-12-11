// Map — OpenStreetMap vector map viewer
// Vector tiles (OpenMapTiles schema, OpenFreeMap by default) via
// lib/_maptiles.js, drawn for e-ink by lib/_maprender.js; Nominatim for
// search (app.mapsearch).

var maptiles = require('./_maptiles.js');
var maprender = require('./_maprender.js');
var directions = require('./_directions.js');
var route = require('./_route.js');
var risk = require('./_risk.js');

var TILE_SIZE = 256;   // world px per tile at s.zoom; vector tiles draw at 2x this
var MIN_ZOOM = 6;        // a city-to-city route fits (~600 km across)
var MAX_ZOOM = 19;       // tiles stop at z14 and overzoom from there; z19 is ~70m across
var FIT_MAX_ZOOM = 18;   // fitting pins never opens closer than this
var PAN_PX = 80;
var _lastZoomFactor = 0;   // cached Math.pow(2, zoom) * TILE_SIZE
var _lastZoom = -1;
// World px per tile = TILE_SIZE * _mapScale: on a dense screen (env.scale > 1)
// a zoom level covers the same ground as on the 600x800 panel, and the tiles'
// text and lines scale with the rest of the UI (lib/_maprender.js o.scale).
var _mapScale = 1;
function setMapScale(env, s) {
  var k = Math.max(1, uiScale(env));
  if (k === _mapScale) return;
  _mapScale = k; _lastZoom = -1;
  if (s && typeof s.lat === 'number') { s.cx = lon2x(s.lon, s.zoom); s.cy = lat2y(s.lat, s.zoom); }
}

// With a layer engine the map is a retained tree (mapTree): a still view
// group clipped to the map area, a body group inside it and the tiles canvas
// hung under the body, then the floating controls as one canvas above. On
// VSYNC the tiles canvas is drawn with a margin around the view and a drag or
// pinch moves the body with ui.to (no JS render); the tiles are redrawn once,
// when the gesture lands, and the body goes back to rest in that frame. INK
// draws no margin and moves nothing while the finger is down: one frame per
// gesture, at release. Without layers render() paints the plain raster.
var MAP_VIEW = 'root/map/view';
var MAP_BODY = 'root/map/body';
var _mapRect = null;     // {top, h} of the map area, from the last frame
var _gest = null;        // live drag {dx, dy} or pinch {k, f0x, f0y, fx, fy}
var _holdUntil = 0;      // a pinch is settling onto its whole zoom
var _lastMissing = 0;
var _areaRev = 0;        // bumped while the raster map area is incomplete
var _tilesDeps = null;   // what the tiles canvas shows; kept while a gesture holds it
var _texDrawnAt = 0;     // when the tiles canvas last repainted
var PINCH_REPAINT_MS = 400;
// A texture repaint holds the JS thread (100-300 ms on a phone), and the body
// only follows the fingers from JS: mid-pinch it repaints once the fingers
// have held still this long, and the old texture keeps scaling until then.
var PINCH_STILL_MS = 120;
// Logs where each map paint goes (phases in ms, decode time); dev only.
var PROFILE = false, _prof = null, _texPaintMs = 0;
var _bodyRest = null, _bodyOff = false;
var _L = null;           // the last frame's mapLayout, for directions
var _card = null;        // the place whose card is up (a tapped pin, a search result)
var _backGesture = null; // touch gesture that already did a Back
var _riskCard = null;    // a tapped risk cell: {key, i, j, lat, lon}

// The body follows the finger: VSYNC, full screen.
function mapLive(env) {
  return uiTreeMode(env) && !isEmbedded(env) && layersAnimate(env);
}

function mapMargin(env) {
  return Math.round(Math.min(env.w, env.h) / 4);
}

// Where the map texture's center sits on screen for the live gesture. A
// pinch that crossed a whole zoom redrew the texture at that zoom (g.tex,
// mapTree): it was drawn as the gesture stood then (scale tex.K, fingers at
// tex.fx/fy), so from there it is a pinch of k / K about those fingers.
// orig: the center of the texture the gesture started on.
function gestureCardCenter(env, g, orig) {
  var R = _mapRect, vx = env.w / 2, vy = R.top + R.h / 2;
  if (g.pinch && g.tex && !orig) {
    var kr = g.k / g.tex.K;
    return { x: g.fx + (vx - g.tex.fx) * kr, y: g.fy + (vy - g.tex.fy) * kr, k: kr };
  }
  if (g.pinch) return { x: g.fx + (vx - g.f0x) * g.k, y: g.fy + (vy - g.f0y) * g.k, k: g.k };
  return { x: vx + g.dx, y: vy + g.dy, k: 1 };
}

// s.zoom is fractional at rest: a live pinch lands where the fingers left
// it. Tiles are cut per whole zoom (tileGrid draws floor(zoom) scaled up).
// The zoom step (relative to s.zoom) a pinch at scale k shows, clamped.
function pinchStep(s, k) {
  var n = Math.log(k) / Math.LN2;
  return Math.max(MIN_ZOOM - s.zoom, Math.min(MAX_ZOOM - s.zoom, n));
}
// The same, landing on a whole zoom: INK hosts and the raster path step
// whole levels (one full refresh per level, like the -/+ keys).
function pinchLevel(s, k) {
  var n = Math.round(s.zoom + Math.log(k) / Math.LN2) - s.zoom;
  return Math.max(MIN_ZOOM - s.zoom, Math.min(MAX_ZOOM - s.zoom, n));
}
// Mid-pinch the texture is redrawn at the pinch's zoom once the fingers
// pause and it is this far (in zoom levels) from the one on screen.
var PINCH_REBASE_DZ = 0.15;
// The whole zoom the -/+ keys go to from z: the next level up or down
// (14.37 -> 15 or 14, 14 -> 15 or 13).
function zoomStep(z, dir) {
  var w = dir > 0 ? Math.floor(z + 1e-6) + 1 : Math.ceil(z - 1e-6) - 1;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, w));
}

// One whole zoom level in (dir 1) or out (-1), keeping the map point under
// screen (sx, sy) where it is: a double-tap or a two-finger tap.
// Live (VSYNC, layered) the texture on screen scales about the point to the
// new zoom over ZOOM_ANIM_MS, held there (_holdUntil) until the frame after
// repaints at that zoom and puts the body back at rest, as a pinch release
// does. Elsewhere, and while one zoom is still settling, it is a cut.
var ZOOM_ANIM_MS = 220;
function zoomAbout(env, sx, sy, dir, layered) {
  var s = env.state, z = zoomStep(s.zoom, dir);
  if (z === s.zoom) return false;
  var K = Math.pow(2, z - s.zoom), R = _mapRect || { top: 0, h: env.h };
  var vx = env.w / 2, vy = R.top + R.h / 2;
  var wd = worldDelta(sx - vx, sy - vy);
  s.cx = K * s.cx + (K - 1) * wd[0];
  s.cy = K * s.cy + (K - 1) * wd[1];
  s.zoom = z;
  syncLatLon(s);
  _gest = null;
  if (!layered || !_mapRect || _holdUntil) return true;
  moveBody(env, { x: sx + (vx - sx) * K, y: sy + (vy - sy) * K, k: K }, ZOOM_ANIM_MS);
  _holdUntil = Date.now() + ZOOM_ANIM_MS + 10;
  env.timeout(ZOOM_ANIM_MS + 20);
  return false;
}

// The view at s.zoom + n that the pinch shows with the fingers where they
// are now: what release would land on (mapPinch), as a copy of s.
function pinchView(env, s, g, n) {
  var K = Math.pow(2, n), R = _mapRect, vx = env.w / 2, vy = R.top + R.h / 2;
  var pd = worldDelta(vx - (g.fx + (vx - g.f0x) * K), vy - (g.fy + (vy - g.f0y) * K));
  var v = {};
  for (var key in s) v[key] = s[key];
  v.zoom = s.zoom + n; v.cx = K * s.cx + pd[0]; v.cy = K * s.cy + pd[1];
  return v;
}

// Native pinch (env.layers.track, a VSYNC host whose frame clock runs off
// JS): every frame the engine scales the body and moves the labels' anchors
// from the fingers itself, so a busy JS thread (a square painting, a tile
// decoding) no longer stalls the map under them. JS still gets the pinch
// events: they decide the mid-pinch redraws and the zoom it lands on. A pose
// JS sets mid-pinch (a redraw at the pinch's zoom, a label layout) is made
// for the gesture as JS last saw it: trackSync tells the engine which, and it
// carries on from there with no jump. Elsewhere moveBody follows the events.
var _trackSeen = 0;      // the last native pinch the engine reported
function trackDeclare(env, L) {
  var LY = env.layers;
  if (!LY || !LY.track || !mapLive(env)) return;
  var anchor = [], offs = [];
  for (var i = 0; i < _labels.length; i++) {
    var lb = _labels[i];
    anchor.push('root/map/' + lb.node);
    offs.push(lb.ax - lb.w / 2, lb.ay - lb.h / 2);
  }
  LY.track({ x: 0, y: L.viewTop, w: env.w, h: L.viewH, originX: 0, originY: L.viewTop,
             scale: [MAP_BODY], anchor: anchor, anchorOffsets: offs });
}
// Is the engine moving this pinch? Asked on its first event (the engine has
// already claimed it: the host posts the pinch before queueing it for JS).
function trackClaim(env) {
  var st = env.layers && env.layers.trackState ? env.layers.trackState() : null;
  if (!st || st.gesture === _trackSeen) return false;
  _trackSeen = st.gesture;
  return true;
}
function trackSync(env) {
  if (_gest && _gest.pinch && _gest.native && env.layers && env.layers.trackRebase)
    env.layers.trackRebase(_gest.fx, _gest.fy, _gest.k);
}

// Put the body's center at screen point c (view-local in ui.to).
function moveBody(env, c, duration) {
  trackSync(env);
  _bodyOff = true;
  ui.to(env, 'body', { cx: c.x, cy: c.y - _mapRect.top, scale: c.k, duration: duration });
  if (_labelLayer) {
    var t0 = PROFILE ? Date.now() : 0;
    moveLabels(env, c, duration);
    if (PROFILE) { var dt = Date.now() - t0; _labelProf.n++; _labelProf.sum += dt; _labelProf.max = Math.max(_labelProf.max, dt); }
  }
}
var _labelProf = { n: 0, sum: 0, max: 0 };

function syncLatLon(s) {
  s.lat = y2lat(s.cy, s.zoom);
  s.lon = x2lon(s.cx, s.zoom);
}

// A pinch: the texture follows the fingers. Live (VSYNC) the view lands
// where the fingers left it, at a fractional zoom, with one redraw; INK and
// the raster path land on the nearest whole zoom, keeping the map under the
// fingers where it is.
function mapPinch(env, p, layered) {
  var s = env.state;
  if (p.began || !_gest || !_gest.pinch) {
    _gest = { pinch: true, f0x: p.x, f0y: p.y, k: 1, fx: p.x, fy: p.y, moveAt: Date.now(), at: { k: 1, x: p.x, y: p.y } };
    if (layered && trackClaim(env)) { _gest.native = true; _bodyOff = true; }
  }
  // Still: within 2% of scale and a few px of where it was when it last
  // moved (a slow pinch creeps under any per-event threshold).
  var ga = _gest.at;
  if (Math.abs(Math.log(p.scale / ga.k)) > 0.02 || Math.abs(p.x - ga.x) + Math.abs(p.y - ga.y) > uiPx(env, 3)) {
    _gest.moveAt = Date.now(); _gest.at = { k: p.scale, x: p.x, y: p.y };
  }
  _gest.k = p.scale; _gest.fx = p.x; _gest.fy = p.y;
  if (PROFILE) {
    // The longest wait between two pinch events: how long the body froze.
    var pnow = Date.now(), pr = _gest.pr || (_gest.pr = { at: pnow, gap: 0, n: 0 });
    if (!p.ended) pr.gap = Math.max(pr.gap, pnow - pr.at);
    pr.at = pnow; pr.n++;
    if (p.ended) {
      env.log('map prof pinch events=' + pr.n + ' maxGap=' + pr.gap + 'ms scale=' + p.scale.toFixed(2) +
              ' labels=' + _labels.length + ' moveLabels avg=' + (_labelProf.n ? (_labelProf.sum / _labelProf.n).toFixed(2) : 0) +
              'ms max=' + _labelProf.max + 'ms n=' + _labelProf.n);
      _labelProf = { n: 0, sum: 0, max: 0 };
    }
  }
  if (!p.ended) {
    if (!layered) return false;
    if (!_gest.native) moveBody(env, gestureCardCenter(env, _gest), 0);
    // Far enough from the texture's zoom: a frame redraws it there once the
    // fingers pause (mapTree, which keeps a timer for it from then on).
    var far = Math.abs(pinchStep(s, _gest.k) - (_gest.tex ? _gest.tex.n : 0)) > PINCH_REBASE_DZ;
    if (!far) { _gest.far = false; return false; }
    if (_gest.far) return false;
    _gest.far = true;
    return true;
  }
  var g = _gest;
  _gest = null;
  // The engine stops at this same sample (the host posted it first); reading
  // its state ends the tracking before the release moves the body itself.
  if (g.native) env.layers.trackState();
  if (p.cancelled) return true;
  var n = layered ? pinchStep(s, p.scale) : pinchLevel(s, p.scale);
  if (!_mapRect) { s.zoom += n; return true; }
  // Unclamped, a live pinch is already where it lands: the next frame
  // repaints at the new zoom and puts the body back in the same instant.
  var exact = layered && Math.abs(n - Math.log(p.scale) / Math.LN2) < 1e-9;
  g.k = Math.pow(2, n);
  var c0 = gestureCardCenter(env, g, true);
  var R = _mapRect;
  var pd = worldDelta(env.w / 2 - c0.x, R.top + R.h / 2 - c0.y);
  s.cx = g.k * s.cx + pd[0];
  s.cy = g.k * s.cy + pd[1];
  s.zoom += n;
  syncLatLon(s);
  if (!layered || exact) return true;
  // The texture on screen may be a later one (g.tex): settle that one.
  moveBody(env, gestureCardCenter(env, g), 150);
  _holdUntil = Date.now() + 160;
  env.timeout(170);
  return false;
}

// Device fix via the shared provider (native env.location or Android env.jni).
var _gps = { valid: false, lat: 0, lon: 0 };
var _gpsFetching = false;

// Curated pins overlaid on the map. File resolution (see
// docs/data-organization.md):
//   param `path` -> explicit, e.g. summary/2026-06-30/brighton-beach/map.json
//   param `pins` -> legacy bare filename
//   param `date+slug` / `slug` -> summary/<date|today>/<slug>/map.json
//   no param     -> summary/<today>/<newest query folder with a map.json>/map.json
//   fallback     -> flat map-pins.json, then latefood.json
// Shape: { items: [{name, lat, lon, star, src, verified}] }.
var _pins = null;
// A place handed over with details (lib/_intents.js openPlace: an event's
// address): one starred pin, kept until the next one replaces it.
var _placePin = null;
function allPins() {
  var list = _pins || [];
  return _placePin ? list.concat([_placePin]) : list;
}

// Local date key (YYYY-MM-DD) from the device clock; keys the day's query folder.
function pinsDateKey(env) {
  var t = env.system && env.system.time;
  var d = (t instanceof Date) ? t : (typeof t === 'number' ? new Date(t) : new Date());
  var m = ('0' + (d.getMonth() + 1)).slice(-2);
  var day = ('0' + d.getDate()).slice(-2);
  return d.getFullYear() + '-' + m + '-' + day;
}

// The most recently written sub-directory of `dir` holding a map.json, or null.
function pinsNewestSubdir(env, dir) {
  var list = env.fs && env.fs.readDirStat && env.fs.readDirStat(dir);
  if (!list || !list.length) return null;
  var best = null, bestT = -1;
  for (var i = 0; i < list.length; i++) {
    if (!list[i].isDir) continue;
    var st = env.fs.stat(dir + '/' + list[i].name + '/map.json');
    if (st && st.mtime > bestT) { bestT = st.mtime; best = list[i].name; }
  }
  return best;
}

// Resolve the pins file, or null to let loadPins fall back to legacy flat files.
function pinsFile(env) {
  var p = env.params || {};
  if (p.path) return p.path;
  if (p.pins) return p.pins;
  var dir = 'summary/' + (p.date || pinsDateKey(env));
  if (p.slug) return dir + '/' + p.slug + '/map.json';
  var combo = pinsNewestSubdir(env, dir);
  if (combo) return dir + '/' + combo + '/map.json';
  return null;
}

function mapLineH(size) {
  return Math.ceil(size * 1.16);
}

function mapButtonSize(env) {
  return uiTouchSize(env, 64, { min: 72, max: 92 });
}

function mapFloatingPlate(ctx, env, x, y, w, h) {
  // Square white plate under a floating key (round 4: no rounded corners).
  ctx.setColor(THEME.bg);
  ctx.fillRect(x, y, w, h);
  ctx.setColor(THEME.ink);
}

function drawMapFloatingButton(ctx, env, label, x, y, w, h, id) {
  mapFloatingPlate(ctx, env, x, y, w, h);
  drawButton(ctx, env, label, x, y, w, h, id, { size: FONT.body });
}

var LEGACY_PINS_MS = 24 * 3600 * 1000;
function freshLegacy(env, name) {
  var st = env.fs && env.fs.stat ? env.fs.stat(name) : null;
  if (!st || Date.now() - st.mtime > LEGACY_PINS_MS) return null;
  return env.fs.read(name);
}

function loadPins(env) {
  _pins = [];
  try {
    var file = pinsFile(env);
    var raw = file && env.fs && env.fs.read(file);
    // Legacy fallback when no query folder resolved (or it was empty), only
    // while fresh: a months-old map-pins.json opened every map on last
    // summer's Brooklyn pins instead of where you are.
    if (!raw) raw = freshLegacy(env, 'map-pins.json');
    if (!raw) raw = freshLegacy(env, 'latefood.json');
    if (!raw) return;
    var data = JSON.parse(raw);
    var items = (data && data.items) || [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (typeof it.lat === 'number' && typeof it.lon === 'number') {
        _pins.push(it);
      }
    }
  } catch (e) { _pins = []; }
}

// Load the pins, and frame them whenever their file is new to this instance:
// first open, a newer summary, or a reused/hot-reloaded instance that never
// saw this file. The fitted file is kept in state (cleared by init), so a pan
// the user makes afterwards survives until the data changes. Re-checked at most every 2s.
var _pinsKey = null, _pinsCheckedAt = 0;
function ensurePins(env, force) {
  var t = Date.now();
  if (!force && _pins && t - _pinsCheckedAt < 2000) return;
  _pinsCheckedAt = t;
  var file = pinsFile(env);
  var st = file && env.fs && env.fs.stat ? env.fs.stat(file) : null;
  var key = (file || 'legacy') + '@' + (st ? st.mtime : 0);
  if (key !== _pinsKey || !_pins) { loadPins(env); _pinsKey = key; }
  var s = env.state;
  // With a curated overlay present, frame all its pins instead of the GPS
  // dot: the user opened the map to see the places. Lock out the late-GPS
  // auto-recenter so the fix arriving a beat later can't yank the view away
  // (Locate still recenters on demand).
  // Directions frame their own route instead.
  if (_pins && _pins.length && s._fitKey !== key) {
    s._gpsLocked = true;
    if (!directions.active(env)) fitPinsView(env);
    s._fitKey = key;
  }
}

var _gpsFreshAsked = false;

// A provider reply as the map keeps it; acc (m) and t (when the fix was taken)
// tell directions whether it is good enough to navigate by.
function gpsFix(r) {
  var age = typeof r.age === 'number' ? r.age : 0;
  return { valid: true, lat: r.lat, lon: r.lng, acc: typeof r.acc === 'number' ? r.acc : null,
           t: Date.now() - age };
}
var _gpsLiveRevision = 0;

// Keep the best fix, not just the newest: network answers first and often at
// ±500 m, so a newer rough fix must not replace a precise one still under
// 15 s old. An older fix only wins when it is more accurate too.
function acceptFix(r) {
  if (!r || typeof r.lat !== 'number' || typeof r.lng !== 'number') return;
  var f = gpsFix(r), g = _gps, now = Date.now();
  if (g.valid && g.acc != null && f.acc != null) {
    if (now - g.t < 15000 && f.acc > Math.max(g.acc * 2, g.acc + 20)) return;
    if (f.t < g.t && f.acc >= g.acc) return;
  }
  _gps = f;
}

// A listener kept on while directions need it (location.watch); null when
// off, 'poll' on a host without one (requestLocation is polled instead).
var _watch = null;
// The map draws no frame while another screen covers it, and the runtime
// does not say so; the listener still gets fixes. A fix arriving with no map
// frame for COVERED_MS turns GPS off, unless a trip is being navigated.
var COVERED_MS = 15000, _frameAt = 0;
function watchGps(env, on) {
  if (on && !_watch) {
    var prov;
    try { prov = require('location'); } catch (e) { prov = null; }
    _watch = (prov && prov.watch && prov.watch(env, function (r) {
      acceptFix(r);
      if (Date.now() - _frameAt > COVERED_MS && !directions.isNav(env)) watchGps(env, false);
    })) || 'poll';
  } else if (!on && _watch) {
    if (_watch !== 'poll') _watch.stop();
    _watch = null;
  }
  return !!_watch && _watch !== 'poll';
}

// What Locate says while it waits or after it failed: a dead request
// otherwise looks like a dead button. _gpsErr keeps the provider's reason.
var _locMsg = '', _locMsgUntil = 0, _gpsErr = '';
function locMsg(text, ms) { _locMsg = text; _locMsgUntil = text ? Date.now() + ms : 0; }

// Android location grant: asked when the user taps Locate (and once ever on
// first open), re-checked on the next frames until the dialog is answered.
// _permWaitUntil > now = a dialog may be up; a grant then locates at once.
var _permWaitUntil = 0, _permCheckAt = 0, _permChecking = false;
function askLocationPermission(env, prov) {
  if (!prov.askPermission) return;
  prov.askPermission(env);
  _permWaitUntil = Date.now() + 60000;
}
function pollLocationPermission(env) {
  if (!_permWaitUntil || _permChecking) return;
  var now = Date.now();
  if (now > _permWaitUntil) { _permWaitUntil = 0; return; }
  if (now < _permCheckAt) return;
  _permCheckAt = now + 500;
  var prov;
  try { prov = require('location'); } catch (e) { return; }
  _permChecking = true;
  prov.permission(env).then(function(ok) {
    _permChecking = false;
    if (!ok) return;
    _permWaitUntil = 0;
    _gpsErr = '';
    var s = env.state;
    s._locateRequested = true;
    locMsg('Locating...', 60000);
    requestLocation(env);
  }, function() { _permChecking = false; });
}

function requestLocation(env, userAsked) {
  if (_gpsFetching) return;
  var prov;
  try { prov = require('location'); } catch (e) { return; }
  if (!prov || !prov.get) return;
  if (prov.permission && !(env.location && env.location.get)) {
    prov.permission(env).then(function(ok) {
      if (ok) return;
      var s = env.state;
      if (userAsked || !s.locPermAsked) {
        s.locPermAsked = true;
        askLocationPermission(env, prov);
      }
    });
  }
  _gpsFetching = true;
  var revision = _gpsLiveRevision;
  Promise.resolve().then(function() { return prov.get(env); }).then(function(r) {
    _gpsFetching = false;
    _gpsErr = '';
    if (revision === _gpsLiveRevision) acceptFix(r);
  }, function(e) {
    _gpsFetching = false;
    _gpsErr = String(e || 'no fix');
    env.log('map: location failed: ' + _gpsErr);
  });

  // Polling get() only ever replays the OS cache; fire a one-shot live request so
  // the cache actually refreshes (and upgrade to it when it lands).
  if (!_gpsFreshAsked && prov.getFresh) {
    _gpsFreshAsked = true;
    Promise.resolve().then(function() { return prov.getFresh(env); }).then(function(r) {
      _gpsFreshAsked = false;
      if (r && typeof r.lat === 'number' && typeof r.lng === 'number') {
        _gpsLiveRevision++;
        acceptFix(r);
      }
    }, function(e) { _gpsFreshAsked = false; if (!_gpsErr) _gpsErr = String(e || 'no fix'); });
  }
}

// Keep showing the cached position while Locate waits for its fresh fix.
// Clear the request on failure too, so an unrelated future fix cannot move it.
function finishLocate(s) {
  if (!s._locateRequested || _gpsFetching || _gpsFreshAsked) return false;
  s._locateRequested = false;
  if (!_gps.valid) {
    locMsg(/permission|denied/i.test(_gpsErr) ? 'Location permission off' : 'Location unavailable', 8000);
    return false;
  }
  locMsg('', 0);
  centerOnLocation(s, _gps);
  return true;
}

function updateZoomCache(zoom) {
  if (zoom !== _lastZoom) {
    _lastZoom = zoom;
    _lastZoomFactor = Math.pow(2, zoom) * TILE_SIZE * _mapScale;
  }
}

// Mercator projection helpers (use cached zoom factor)
function lon2x(lon, zoom) {
  updateZoomCache(zoom);
  return ((lon + 180) / 360) * _lastZoomFactor;
}
function lat2y(lat, zoom) {
  updateZoomCache(zoom);
  var r = lat * Math.PI / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * _lastZoomFactor;
}
function x2lon(x, zoom) {
  updateZoomCache(zoom);
  return x / _lastZoomFactor * 360 - 180;
}
function y2lat(y, zoom) {
  updateZoomCache(zoom);
  var n = Math.PI - 2 * Math.PI * y / _lastZoomFactor;
  return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

// Convert lat/lon to screen pixel
// Heading-up (directions): the map turns by -_viewRot about the middle of the
// map area. Set once per frame (mapFrameStart) from directions.rotation; 0 is
// north up. toScreen, the tiles (lib/_maprender.js o.rot) and panning
// (worldDelta) all use it, so pins, the route and taps land together.
var _viewRot = 0;

function toScreen(lat, lon, cx, cy, zoom, W, H) {
  var px = lon2x(lon, zoom) - cx, py = lat2y(lat, zoom) - cy;
  if (_viewRot) {
    var c = Math.cos(-_viewRot), sn = Math.sin(-_viewRot), x = px;
    px = x * c - py * sn; py = x * sn + py * c;
  }
  return { x: px + W / 2, y: py + H / 2 };
}

// A screen-space move (a drag) as a move of the map's world centre.
function worldDelta(dx, dy) {
  if (!_viewRot) return [dx, dy];
  var c = Math.cos(_viewRot), sn = Math.sin(_viewRot);
  return [dx * c - dy * sn, dx * sn + dy * c];
}

// Vector tiles covering the view, drawn by lib/_maprender.js. Tile servers
// cut 512px tiles, so the data zoom is one below the 256px view zoom (but
// see tileGrid for 12, and
// overzoomed past the source's maxzoom). Returns how many tiles are not on
// screen yet (fetching, or still decoding). ctx null only counts the tiles
// ready to draw (and advances their decodes) into _frameTiles.ready.
// A tile not decoded yet draws the best decoded stand-in instead of blank
// paper: the same tile at another detail level, else its decoded ancestor
// scaled up and its decoded children (zooming out), clipped to its square.
// lab {top, left, right}: the visible part of the canvas, in its own
// coordinates; tile labels stay inside it (and above labelBottom), so none
// runs under the status bar or off a texture's margin past the screen edge.
var _frameTiles = null;  // { until, deferred, ready, reserved }: this frame's decode budget
var STANDIN_UP = 6, STANDIN_DOWN = 3;

// Detail zoom: what a zoom shows (buildings, POIs, minor roads). A dense
// screen (env.scale >= 2) shows one level more detail at the same ground
// scale; widths and text sizes keep the real zoom.
function detailZoom(zoom) { return zoom + (_mapScale >= 2 ? 1 : 0); }
function tileDetail(zoom) { var zd = detailZoom(zoom); return zd >= 17 ? 2 : zd >= 16 ? 1 : 0; }

// Data zoom, tile edge (px) and tile range covering a w x h view of s.
function tileGrid(env, s, W, mapH) {
  var st = maptiles.status(env);
  // Zoom 12 reads data zoom 12 itself: it is the first that carries the
  // minor streets (11 has arterials only), at 4x the tiles.
  // A fractional zoom draws the tiles of the whole zoom below it, scaled up.
  var zl = Math.floor(s.zoom + 1e-9);
  var dz = Math.max(st.minzoom, Math.min(st.maxzoom, zl === 12 ? 12 : zl - 1));
  var size = TILE_SIZE * _mapScale * Math.pow(2, s.zoom - dz);
  var x0 = s.cx - W / 2, y0 = s.cy - mapH / 2;
  // Turned, the screen's corners reach a disc around the centre: cover it.
  var rr = _viewRot ? Math.ceil(Math.sqrt(W * W + mapH * mapH) / 2) : 0;
  return { dz: dz, minzoom: st.minzoom, size: size, x0: x0, y0: y0,
           tx0: Math.floor((rr ? s.cx - rr : x0) / size), tx1: Math.floor((rr ? s.cx + rr : x0 + W - 1) / size),
           ty0: Math.floor((rr ? s.cy - rr : y0) / size), ty1: Math.floor((rr ? s.cy + rr : y0 + mapH - 1) / size) };
}
function tileCount(env, s, W, mapH) {
  var g = tileGrid(env, s, W, mapH);
  return (g.tx1 - g.tx0 + 1) * (g.ty1 - g.ty0 + 1);
}

function drawTiles(ctx, env, s, W, mapH, mapTop, labelBottom, boxes, lab) {
  var G = tileGrid(env, s, W, mapH), dz = G.dz, size = G.size, x0 = G.x0, y0 = G.y0;
  var budget = _frameTiles || { until: Date.now() + 250 };
  var detail = tileDetail(s.zoom);
  var list = [], missing = 0, holes = [];
  // A frame that loads several views (a pinch prefetching the next zoom)
  // reserves for all of them once; else each call is its own frame.
  if (!budget.reserved) maptiles.reserve((G.tx1 - G.tx0 + 1) * (G.ty1 - G.ty0 + 1));
  for (var ty = G.ty0; ty <= G.ty1; ty++) {
    for (var tx = G.tx0; tx <= G.tx1; tx++) {
      var ox = Math.round(tx * size - x0), oy = Math.round(ty * size - y0) + mapTop;
      var t = maptiles.get(env, dz, tx, ty, budget, detail);
      if (t) { list.push({ tile: t, ox: ox, oy: oy, size: size }); continue; }
      missing++;
      if (!ctx) continue;
      // The same tile decoded at another detail level draws as itself.
      var same = maptiles.peek(dz, tx, ty, detail);
      if (same) list.push({ tile: same, ox: ox, oy: oy, size: size });
      else holes.push({ tx: tx, ty: ty, x: ox, y: oy });
    }
  }
  if (!ctx) { budget.ready = list.length; return missing; }
  var o = { zoom: s.zoom, detailZoom: detailZoom(s.zoom), scale: _mapScale, w: W, h: mapTop + mapH, color: mapColor(env) };
  // Stand-ins go under everything else; a rotated view cannot clip a tile's
  // turned square, so heading-up shows only same-tile stand-ins.
  if (_prof) _prof.standinT0 = Date.now();
  if (!_viewRot && holes.length) drawStandIns(ctx, env, o, G, dz, holes, list, detail, mapTop, mapH);
  if (_prof) { _prof.standins = (_prof.standins || 0) + Date.now() - _prof.standinT0; delete _prof.standinT0; _prof.holes = holes.length; }
  if (list.length) maprender.draw(ctx, env, list, { labels: !_labelLayer, prof: _prof, zoom: s.zoom, detailZoom: o.detailZoom, color: o.color, top: lab ? lab.top : mapTop,
                                            bottom: labelBottom, left: lab ? lab.left : 0, right: lab ? lab.right : W, boxes: boxes, w: W, h: mapTop + mapH,
                                            rot: _viewRot, px: W / 2, py: mapTop + mapH / 2, scale: _mapScale });
  return missing;
}

// One tile (z, tx, ty) drawn at `size` with its top-left at (ox, oy), its
// features cut to rect r (clip + cull), no labels.
function drawClipped(ctx, env, o, tile, ox, oy, size, r, mapTop, mapH) {
  var x0 = Math.max(0, r.x), y0 = Math.max(mapTop, r.y);
  var x1 = Math.min(o.w, r.x + r.w), y1 = Math.min(mapTop + mapH, r.y + r.h);
  if (x1 <= x0 || y1 <= y0) return;
  ctx.save();
  ctx.clip(x0, y0, x1 - x0, y1 - y0);
  maprender.draw(ctx, env, [{ tile: tile, ox: ox, oy: oy, size: size }],
                 { zoom: o.zoom, detailZoom: o.detailZoom, color: o.color, scale: o.scale, w: o.w, h: o.h, labels: false,
                   top: y0, bottom: y1, boxes: [], cull: { x0: x0, y0: y0, x1: x1, y1: y1 } });
  ctx.restore();
}

// Stand-ins for the missing tiles (holes): the nearest decoded ancestor of
// each, drawn once per ancestor clipped to the box round its holes (one
// paint for the four quarters of a parent, not four), then decoded
// descendants per hole (each on cleared paper, or the ancestor's lines would
// show through). The real tiles inside such a box get paper first, as they
// draw no background of their own.
function drawStandIns(ctx, env, o, G, dz, holes, list, detail, mapTop, mapH) {
  var groups = {}, keys = [], boxes = [];
  for (var hi = 0; hi < holes.length; hi++) {
    var hq = holes[hi], sq = { x: hq.x, y: hq.y, w: Math.round((hq.tx + 1) * G.size - G.x0) - hq.x,
                               h: Math.round((hq.ty + 1) * G.size - G.y0) + mapTop - hq.y };
    hq.sq = sq;
    for (var k = 1; k <= STANDIN_UP && dz - k >= G.minzoom; k++) {
      var ax = hq.tx >> k, ay = hq.ty >> k, a = maptiles.peek(dz - k, ax, ay, detail);
      if (!a) continue;
      var key = k + '/' + ax + '/' + ay, gr = groups[key];
      if (!gr) { gr = groups[key] = { a: a, k: k, ax: ax, ay: ay, x0: sq.x, y0: sq.y, x1: sq.x + sq.w, y1: sq.y + sq.h }; keys.push(key); }
      gr.x0 = Math.min(gr.x0, sq.x); gr.y0 = Math.min(gr.y0, sq.y);
      gr.x1 = Math.max(gr.x1, sq.x + sq.w); gr.y1 = Math.max(gr.y1, sq.y + sq.h);
      break;
    }
  }
  for (var gi = 0; gi < keys.length; gi++) {
    var g = groups[keys[gi]], as = G.size * (1 << g.k), box = { x: g.x0, y: g.y0, w: g.x1 - g.x0, h: g.y1 - g.y0 };
    drawClipped(ctx, env, o, g.a, Math.round(g.ax * as - G.x0), Math.round(g.ay * as - G.y0) + mapTop, as, box, mapTop, mapH);
    boxes.push(box);
  }
  for (var di = 0; di < holes.length; di++) drawDescendants(ctx, env, o, G, dz, holes[di].tx, holes[di].ty, detail, mapTop, mapH, 1);
  if (!boxes.length) return;
  ctx.setColor(THEME.bg);
  for (var li = 0; li < list.length; li++) {
    var t = list[li];
    for (var bi = 0; bi < boxes.length; bi++) {
      var bx = boxes[bi];
      if (t.ox < bx.x + bx.w && bx.x < t.ox + t.size && t.oy < bx.y + bx.h && bx.y < t.oy + t.size) { ctx.fillRect(t.ox, t.oy, t.size, t.size); break; }
    }
  }
}

function drawDescendants(ctx, env, o, G, z, tx, ty, detail, mapTop, mapH, depth) {
  if (depth > STANDIN_DOWN || z + 1 > 22) return;
  var cs = G.size / (1 << depth);
  for (var j = 0; j < 2; j++) {
    for (var i = 0; i < 2; i++) {
      var cx = tx * 2 + i, cy = ty * 2 + j, c = maptiles.peek(z + 1, cx, cy, detail);
      if (!c) { drawDescendants(ctx, env, o, G, z + 1, cx, cy, detail, mapTop, mapH, depth + 1); continue; }
      var ox = Math.round(cx * cs - G.x0), oy = Math.round(cy * cs - G.y0) + mapTop;
      var r = { x: ox, y: oy, w: Math.round((cx + 1) * cs - G.x0) - ox, h: Math.round((cy + 1) * cs - G.y0) + mapTop - oy };
      ctx.setColor(THEME.bg);
      ctx.fillRect(r.x, r.y, r.w, r.h);
      drawClipped(ctx, env, o, c, ox, oy, cs, r, mapTop, mapH);
    }
  }
}

function getMapH(env) {
  // The map runs edge to edge, under the status and navigation bars; the
  // controls float on top of it inside the safe insets.
  return Math.max(200, env.h);
}

function centerOnLocation(s, loc) {
  s.lat = loc.lat;
  s.lon = loc.lon;
  s.cx = lon2x(s.lon, s.zoom);
  s.cy = lat2y(s.lat, s.zoom);
}

// Center/zoom to frame all overlay pins WITHOUT issuing a fetch, so init can
// try the disk cache first. Returns true if it moved the view.
function fitPinsView(env) {
  if (!_pins || !_pins.length) return false;
  var s = env.state;
  var minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (var i = 0; i < _pins.length; i++) {
    var p = _pins[i];
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
  }
  // Fit into the band the floating keys leave free: Back/zoom on top, the
  // control row plus status/credit lines below.
  var H = getMapH(env), b = mapButtonSize(env);
  var padTop = b + GAP * 2 + 24;
  var padBot = b + uiFooterBottomPad(env) + mapLineH(FONT.small) * 2 + GAP * 3 + 8;
  fitBox(env, { minLat: minLat, maxLat: maxLat, minLon: minLon, maxLon: maxLon },
         uiHeaderTopInset(env) + padTop, H - padBot, 48);
  return true;
}

// Center on a lat/lon box at the closest zoom where it fits between screen
// rows top..bottom with `pad` px at the sides (pins, a route).
function fitBox(env, box, top, bottom, pad) {
  var s = env.state, W = env.w, mapTop = 0, H = getMapH(env);
  var minLat = box.minLat, maxLat = box.maxLat, minLon = box.minLon, maxLon = box.maxLon;
  var cLat = (minLat + maxLat) / 2, cLon = (minLon + maxLon) / 2;
  var padTop = top - mapTop, padBot = mapTop + H - bottom;
  var z = FIT_MAX_ZOOM;
  for (; z > MIN_ZOOM; z--) {
    var spanX = lon2x(maxLon, z) - lon2x(minLon, z);
    var spanY = lat2y(minLat, z) - lat2y(maxLat, z); // lat2y inverts: south=larger y
    if (spanX <= W - 2 * pad && spanY <= H - padTop - padBot) break;
  }
  s.zoom = z;
  s.lon = cLon;
  s.cx = lon2x(cLon, z);
  // The band's middle sits (padTop - padBot) / 2 below the map's middle.
  s.cy = lat2y(cLat, z) - (padTop - padBot) / 2;
  s.lat = y2lat(s.cy, z);
}

function fitPins(env) {
  return fitPinsView(env);
}

function handleMapInput(env, ev) {
  var s = env.state, inp = env.input || {};
  var dr = directions.input(env, ev);
  if (dr !== undefined) return dr;
  var layered = mapLive(env) && !!_mapRect;
  // Double-tap zooms in one level about the tap, a two-finger tap out about
  // the fingers (the first tap of a double tap already landed as a tap).
  var tg = tapGesture(env, ev);
  if (tg && tg.kind === 'twotap') {
    mapPinch(env, { ended: true, cancelled: true, scale: 1, x: tg.x, y: tg.y }, layered);
    return zoomAbout(env, tg.x, tg.y, -1, layered);
  }
  if (tg && !inp.hit && _L) {
    _riskCard = null;
    return zoomAbout(env, tg.x, tg.y, 1, layered);
  }
  if (ev && ev.kind === 'pinch' && ev.pinch) return mapPinch(env, ev.pinch, layered);
  var drag = inp.drag;
  if (ev && (ev.kind === 'drag' || ev.kind === 'dragend') && drag && !(_gest && _gest.pinch)) {
    var dx = (drag.x || 0) - (drag.startX || 0), dy = (drag.y || 0) - (drag.startY || 0);
    if (ev.kind === 'drag' && drag.active && !drag.ended) {
      _gest = { dx: dx, dy: dy };
      if (layered) moveBody(env, gestureCardCenter(env, _gest), 0);
      return false;
    }
    _gest = null;
    var wd = worldDelta(dx, dy);
    s.cx -= wd[0]; s.cy -= wd[1];
    syncLatLon(s);
    return true;
  }
  if (ev && ev.kind === 'cancel' && _gest && !_gest.pinch) {
    // A second finger cancels the drag and starts a pinch, which places the
    // texture itself; repainting now would only stall the pinch. A frame
    // later puts back a drag that was cancelled for any other reason.
    _gest = null;
    env.timeout(250);
    return false;
  }
  // The place card (a tapped pin, a search result): Details opens what the
  // pin came with (an event's details) or the venue-detail modal; Directions
  // starts directions to it here on the map.
  if (_card && inp.hit === 'card_info') {
    var c = _card;
    _card = null;
    openPlaceDetails(env, c);
    return true;
  }
  if (_card && inp.hit === 'card_dir') {
    var to = _card;
    _card = null;
    s._gpsLocked = true;
    directions.start(env, to);
    return true;
  }
  // Risk: the toggle, the card's marks, and a tap on a shaded cell.
  if (inp.hit === 'risk_toggle') {
    s.riskOn = s.riskOn === false;
    _riskCard = null;
    return true;
  }
  if (_riskCard && inp.hit && inp.hit.indexOf('risk_mark_') === 0) {
    var what = inp.hit.slice(10);
    if (what !== 'close') risk.mark(env, _riskCard.key, what === 'clear' ? null : what);
    _riskCard = null;
    return true;
  }
  if (ev && ev.kind === 'hold' && !inp.held && inp.touch && _L && !directions.active(env) &&
      inp.touch.y >= _L.viewTop && inp.touch.y < _L.viewTop + _L.viewH) {
    var dp = fromScreen(s, inp.touch.x, inp.touch.y, env.w, _L.viewH, _L.viewTop);
    _riskCard = null;
    _card = { name: 'Dropped pin', label: '', lat: dp.lat, lon: dp.lon, star: false, open: null };
    return true;
  }
  if (ev && ev.kind === 'tap' && !inp.hit && inp.touch && _L && !directions.active(env)) {
    if (_riskCard) { _riskCard = null; return true; }
    var rc = riskCellAtScreen(env, s, inp.touch.x, inp.touch.y);
    if (rc) { _card = null; _riskCard = rc; return true; }
  }

  // A tap on any pin marker or its label (registered as 'pin#<name>') opens
  // its card.
  if (inp.hit && inp.hit.indexOf('pin#') === 0) {
    var tapName = inp.hit.slice(4), all = allPins();
    for (var tp = 0; tp < all.length; tp++) {
      if (all[tp].name !== tapName) continue;
      // Directions own the screen: no card there, straight to the details.
      if (directions.active(env)) openPlaceDetails(env, all[tp]);
      else _card = all[tp];
      return true;
    }
  }

  // Handle input
  var moved = false;
  if (inp.key === 'w' || inp.key === 'W') { s.cy -= PAN_PX; moved = true; }
  if (inp.key === 's' || inp.key === 'S') { s.cy += PAN_PX; moved = true; }
  if (inp.key === 'a' || inp.key === 'A') { s.cx -= PAN_PX; moved = true; }
  if (inp.key === 'd' || inp.key === 'D') { s.cx += PAN_PX; moved = true; }

  // Zoom
  // Live: the same animated zoom as a double tap, about the view's centre.
  var zin = inp.key === 'e' || inp.key === '=' || inp.key === '+' || inp.hit === 'zoom_in';
  var zout = inp.key === 'q' || inp.key === '-' || inp.hit === 'zoom_out';
  if ((zin || zout) && layered) {
    zoomAbout(env, env.w / 2, _mapRect.top + _mapRect.h / 2, zin ? 1 : -1, true);
    return true;
  }
  if (zin) {
    if (s.zoom < MAX_ZOOM) {
      var cLon = x2lon(s.cx, s.zoom);
      var cLat = y2lat(s.cy, s.zoom);
      s.zoom = zoomStep(s.zoom, 1);
      s.cx = lon2x(cLon, s.zoom);
      s.cy = lat2y(cLat, s.zoom);
      moved = true;
    }
  }
  if (zout) {
    if (s.zoom > MIN_ZOOM) {
      var cLon = x2lon(s.cx, s.zoom);
      var cLat = y2lat(s.cy, s.zoom);
      s.zoom = zoomStep(s.zoom, -1);
      s.cx = lon2x(cLon, s.zoom);
      s.cy = lat2y(cLat, s.zoom);
      moved = true;
    }
  }

  // Search: push the search screen as a separate nav-stack widget; it returns
  // a {lat, lon} we recenter on (consumed via takeResult above). F = find; '/'
  // is unreachable on the QWERTY keyboard.
  if (inp.key === 'f' || inp.key === 'F' || inp.key === '/' || inp.hit === 'search_btn') {
    // Search around what is on screen (nearest first from the GPS fix).
    if (env.cacheShared) {
      var hw = env.w / 2, sLat = y2lat(s.cy, s.zoom), sLon = x2lon(s.cx, s.zoom);
      env.cacheShared('_mapsearchNear', { lat: sLat, lon: sLon,
        span: Math.abs(x2lon(s.cx + hw, s.zoom) - x2lon(s.cx - hw, s.zoom)),
        glat: _gps.valid ? _gps.lat : null, glon: _gps.valid ? _gps.lon : null });
    }
    navigateForResult(env, 'app.mapsearch@full', null, 'mapGoto');
    return true;
  }

  // Fit all overlay pins in view (G = fit-to-pins, or the FIT button)
  if (inp.key === 'g' || inp.key === 'G' || inp.hit === 'fit_btn') {
    if (fitPins(env)) moved = false; // fitPins already refetched
  }

  // Bookmark current location
  if (inp.key === 'b') {
    var cLon = x2lon(s.cx, s.zoom);
    var cLat = y2lat(s.cy, s.zoom);
    s.bookmarks.push({ lat: cLat, lon: cLon, label: 'Pin ' + s.bookmarks.length });
  }

  // Pan with the finger. A fling arrives as a swipe instead of a drag end;
  // both move the view by what the finger moved.
  if (inp.swipe && inp.swipe.active && inp.swipe.x != null) {
    var sd = worldDelta(inp.swipe.x - inp.swipe.startX, inp.swipe.y - inp.swipe.startY);
    s.cx -= sd[0];
    s.cy -= sd[1];
    syncLatLon(s);
    _gest = null;
  }

  // Handle locate me (request GPS, center when the fix arrives)
  if (inp.hit === 'locate_btn' || inp.key === 'l') {
    requestLocation(env, true);
    s._locateRequested = true;
    if (!_gps.valid) locMsg('Locating...', 60000);
    // Also use a cached fix immediately if we already have one
    if (_gps.valid) {
      centerOnLocation(s, _gps);
      moved = true;
    }
  }


  return true;
}

module.exports = {
  name: 'app.map',
  params: {},

  init(env) {
    initState(env, {
      // Default: roughly center of Manhattan
      lat: 40.7580,
      lon: -73.9855,
      zoom: 16,
      cx: 0,
      cy: 0,
      bookmarks: [],
      _gpsLocked: false,   // true after first GPS-based center
      _locateRequested: false // locate-me button pressed, waiting for fix
    });
    var s = env.state;
    // A new instance applies its to= params again (paramDirections).
    delete s._dirParam;

    // Clean up stale keys from old code that stored transient data in state
    delete s._mapData;
    delete s._lastBBox;
    delete s._fetching;
    delete s._fetchError;
    delete s._searching;
    delete s._searchResults;
    delete s._searchError;
    delete s._selectedPoi;

    // Use GPS location if already cached this process, otherwise keep default
    if (_gps.valid) {
      centerOnLocation(s, _gps);
      s._gpsLocked = true;
    }

    setMapScale(env, null);
    // Init center from lat/lon
    s.cx = lon2x(s.lon, s.zoom);
    s.cy = lat2y(s.lat, s.zoom);

    // Request fresh GPS fix (async; centers on arrival in render)
    requestLocation(env);

    // Every open frames the places again; _fitKey only keeps a pan from being
    // undone while this instance stays open (render re-checks the file).
    delete s._fitKey;
    ensurePins(env, true);
    // Tiles load from render (disk cache first); the timer retries failed
    // ones and moves the location dot.
    env.timer(directions.isNav(env) ? 2000 : 5000);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env, ev) {
      if (backPressed(env)) {
        // One Back per finger: a held press reports both 'hold' and 'tap',
        // and directions handle Back in steps (Navigate -> Overview -> out),
        // so the second report took one more step. Keys have no gesture.
        var bi = env.input || {}, gid = bi.key ? null : (bi.touch && bi.touch.gestureId);
        if (gid != null && gid === _backGesture) return claimed(false);
        _backGesture = gid;
        if (_card) { _card = null; return claimed(); }
        if (_riskCard) { _riskCard = null; return claimed(); }
        return directions.active(env) ? directions.back(env) : true;
      }
      return handleMapInput(env, ev);
    });
  },

  layout(env) {
    return uiTreeMode(env) ? mapTree(env) : null;
  },

  render(ctx, env) {
    var W = env.w, s = env.state;
    pollLocationPermission(env);
    ctx.clear(THEME.bg);
    if (uiTreeMode(env)) return;
    _labelLayer = false;
    ctx.setColor(THEME.ink);
    mapFrameStart(env);

    // E-ink frames are rare and each one is a full refresh, so they decode
    // more at once.
    _frameTiles = { until: Date.now() + 250, deferred: false, ready: 0 };
    var L = mapLayout(ctx, env, drawMapHeader(ctx, env, s));
    _L = L;
    _mapRect = { top: L.viewTop, h: L.viewH };
    var tileStatus = maptiles.status(env);
    var paintArea = function () {
      ctx.clip(0, L.viewTop, W, L.viewH);
      var zones = [];
      _lastMissing = drawMapArea(ctx, env, s, W, L.viewH, L.viewTop, L.labelBottom, zones, { top: L.mapTop, left: 0, right: W, avoid: controlBoxes(env, L, 0, 0) });
      ctx.unclip();
      for (var zi = 0; zi < zones.length; zi++) env.hitZone(zones[zi][0], zones[zi][1], zones[zi][2], zones[zi][3], zones[zi][4]);
      // Still loading or decoding: the next frame must draw again.
      if (_lastMissing || _frameTiles.deferred) _areaRev++;
    };
    // A full map frame is ~300ms of vector drawing. Keep its pixels (and pin
    // zones) and replay them while the view is unchanged, so a press frame
    // only repaints the button and its inversion lands while the finger is
    // still down.
    if (typeof env.layer === 'function') {
      env.layer('mapview', { x: 0, y: L.viewTop, w: W, h: L.viewH },
                [s.zoom, s.cx, s.cy, W, L.viewTop, L.viewH, L.mapTop, _pinsKey, _placePin, _areaRev,
                 _gps.valid ? [_gps.lat, _gps.lon, _gps.acc] : 0, s.bookmarks.length, directions.lineDeps(env), _viewRot, riskDeps(env)], paintArea);
    } else {
      paintArea();
    }
    if (_frameTiles.deferred) env.timeout(50);
    drawMapOverlays(ctx, env, s, L, _lastMissing, tileStatus);
  },

  destroy(env) {
    env.cancelTimers();
    _gest = null; _holdUntil = 0; _mapRect = null;
    _tilesDeps = null; _bodyRest = null; _bodyOff = false;
    maptiles.trim();
    _pins = null; _pinsKey = null;
    directions.leave(env);
  }
};

// Directions from params, so a message can call them with no handoff code:
// app.map@full(to=37.77,-122.42 | to=<address>, name=..., mode=walk|bike|car)
// (a berrry modal box from an agent reply). Applied once per opening: Stop
// sticks while the map stays on screen. A modal's child outlives the modal
// in the widget pool (no init on reopen), so an instance that was off screen
// for REOPEN_MS counts as reopened; init clears the flag for a new instance.
var REOPEN_MS = 5000;
var _seenAt = {};
function paramDirections(env) {
  var p = env.params || {}, s = env.state;
  var q = p.to != null ? String(p.to).trim() : '';
  var id = String(env.instanceId || ''), now = Date.now(), last = _seenAt[id];
  _seenAt[id] = now;
  var reopened = last != null && now - last > REOPEN_MS && !directions.active(env);
  // from=lat,lon (+ fromName): start there instead of at the GPS fix, for a
  // sample trip somewhere you are not.
  var key = q + '|' + (p.from || '');
  if (!q || (s._dirParam === key && !reopened)) return;
  s._dirParam = key;
  if (p.mode === 'walk' || p.mode === 'bike' || p.mode === 'car') s.dirMode = p.mode;
  var fm = p.from != null && /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(String(p.from));
  directionsTo(env, q, p.name, fm ? { lat: +fm[1], lon: +fm[2], name: String(p.fromName || 'Start') } : null);
}

// Start directions to "lat,lon" or an address (Nominatim, biased to where
// the map is). A point opens Overview now; an address once it resolves.
var _geoAsk = '';
function directionsTo(env, q, name, from) {
  var s = env.state;
  var go = function(lat, lon, label) {
    var to = { lat: lat, lon: lon, name: String(name || label || 'Destination') };
    _placePin = { name: to.name, label: '', lat: lat, lon: lon, star: true, open: null };
    s._gpsLocked = true;
    directions.start(env, to, { back: true, from: from });
  };
  var m = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(q);
  if (m) { go(+m[1], +m[2]); return; }
  if (_geoAsk === q || typeof env.http !== 'function') return;
  _geoAsk = q;
  var c = _gps.valid ? _gps : s;
  var box = typeof c.lat === 'number'
    ? '&viewbox=' + (c.lon - 0.5) + ',' + (c.lat + 0.5) + ',' + (c.lon + 0.5) + ',' + (c.lat - 0.5) : '';
  env.http('https://nominatim.openstreetmap.org/search?q=' + encodeURIComponent(q) + '&format=json&limit=1' + box,
           { headers: { 'User-Agent': 'VibeOS-Map/1.0' } }, function(res) {
    _geoAsk = '';
    var r = res.json && res.json[0];
    if (!r) { env.log('map: no place for ' + q); return; }
    go(+r.lat, +r.lon, String(r.display_name || q).split(',')[0]);
  });
}

// Per-frame bookkeeping before the map is laid out or painted: a place handed
// back by venue detail or search, the pins file, the modal chrome, GPS.
function mapFrameStart(env) {
  var s = env.state;
  setMapScale(env, s);
  _frameAt = Date.now();
  // Returning from that modal via "Show on map": recenter on the chosen venue.
  if (env.cacheShared) {
    var vgoto = env.cacheShared('_venueGoto');
    if (vgoto && typeof vgoto.lat === 'number') {
      s.lat = vgoto.lat; s.lon = vgoto.lon;
      s.cx = lon2x(s.lon, s.zoom); s.cy = lat2y(s.lat, s.zoom);
      env.cacheShared('_venueGoto', null);
    }
  }

  // A search screen (app.mapsearch) we pushed may have returned a place to
  // recenter on. Search/results are now their own nav-stack widgets, not an
  // in-widget mode, so there's no modal-Back handshake to maintain here.
  // Pins first: framing a newly seen pins file must not undo the goto.
  ensurePins(env, false);
  var goto_ = takeResult(env, 'mapGoto');
  if (goto_ && typeof goto_.lat === 'number' && typeof goto_.lon === 'number') {
    s.lat = goto_.lat; s.lon = goto_.lon;
    var place = env.cacheShared && env.cacheShared('_mapPlacePin');
    if (place) {
      env.cacheShared('_mapPlacePin', null);
      _placePin = { name: String(place.name || goto_.label || ''), label: String(place.label || ''),
                    lat: goto_.lat, lon: goto_.lon, star: true, open: place.open || null };
      s.zoom = Math.max(s.zoom, 16);
      s._gpsLocked = true;
    } else if (goto_.label) {
      // A search result: pinned, with its card.
      _placePin = { name: String(goto_.label), label: '', lat: goto_.lat, lon: goto_.lon, star: true, open: null };
      s._gpsLocked = true;
    }
    if (_placePin && _placePin.lat === goto_.lat && _placePin.lon === goto_.lon && !directions.active(env)) _card = _placePin;
    s.cx = lon2x(s.lon, s.zoom);
    s.cy = lat2y(s.lat, s.zoom);
  }
  // Directions handed over (lib/_intents.js openDirections): the destination
  // becomes the starred place pin and Overview opens on it.
  var dirTo = env.cacheShared && env.cacheShared('_mapDirections');
  if (dirTo && dirTo.query && typeof dirTo.lat !== 'number') {
    env.cacheShared('_mapDirections', null);
    directionsTo(env, String(dirTo.query), dirTo.name);
  } else if (dirTo && typeof dirTo.lat === 'number' && typeof dirTo.lon === 'number') {
    env.cacheShared('_mapDirections', null);
    _placePin = { name: String(dirTo.name || 'Destination'), label: String(dirTo.label || ''),
                  lat: dirTo.lat, lon: dirTo.lon, star: true, open: dirTo.open || null };
    s._gpsLocked = true;
    directions.start(env, dirTo, { back: true });
  }
  paramDirections(env);
  // Resumed from saved state: the destination pin comes back with it.
  var dt = directions.to(env);
  if (dt && !_placePin) _placePin = { name: dt.name, label: '', lat: dt.lat, lon: dt.lon, star: true, open: null };
  directions.frame(env);
  _viewRot = directions.rotation(env);

  // Inside app.modal_host: drop its header too, the floating Back covers it.
  if (isEmbedded(env) && env.cacheShared) {
    var mh = env.cacheShared('_modalHdr');
    if (!mh || !mh.chromeless) env.cacheShared('_modalHdr', { chromeless: true });
  }

  // Auto-center on first GPS fix (handles the init() race)
  if (!s._gpsLocked && _gps.valid) {
    centerOnLocation(s, _gps);
    s._gpsLocked = true;
  }

  // Handle deferred locate-me (fix arrives a frame or two after request)
  finishLocate(s);
}

// The retained tree: view (still, clipped) > body (moved by a gesture) >
// tiles, and the floating controls above.
// ---- label layer ----------------------------------------------------------
// Place, water, street, landmark and POI names are not drawn into the tiles
// texture: each is its own small layer over the map at screen size
// (lib/_maprender.js collect() gives the candidates). A pinch or drag moves
// every label to where its anchor is now (moveLabels, a to() per label, no
// paint), so the text keeps its size while the map scales under it.
// The set is stable: a layout places the labels already shown first, where
// they are (same anchor), and only adds others where they fit. A label shown
// at zoom z therefore stays at z+1 while its anchor is on screen; zooming out
// hides the lower ranked of two that collide.
// Anchors are world px divided by 2^zoom, so they compare across zooms.
var _labels = [];        // placed: {key, base, node, kind, text, sym, size, bold, form, wx, wy, w, h, ax, ay, prio, vis}
var _labelView = null;   // the texture the labels are anchored to: {cx, cy, zoom, texW, texH, rot}
var _labelBand = null;   // screen band labels must sit in: {top, bottom, left, right, avoid, viewTop}
var _labelLayoutKey = '';
var _labelC = null;      // the last display transform labels were moved to
var _textW = {};         // measured widths, by size|bold|text
var LABEL_TEXT_MAX = 4000;

// A short layer key per label (layer keys are length-capped; names are not).
function labelNodeKey(str) {
  var h1 = 0x811c9dc5, h2 = 5381;
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = (Math.imul(h2, 33) + c) >>> 0;
  }
  return 'lb' + h1.toString(36) + h2.toString(36);
}
function labelTextW(ctx, text, size, bold) {
  var k = size + (bold ? 'b' : '') + '|' + text, w = _textW[k];
  if (w != null) return w;
  if (++_textW._n > LABEL_TEXT_MAX) _textW = { _n: 0 };
  ctx.setFont(size, bold ? 'bold' : undefined);
  return (_textW[k] = ctx.measureText(text).width);
}
_textW._n = 0;

// Texture px of world anchor (wx, wy) on texture view v (turned like the
// tiles: about the texture centre by -rot).
function labelTex(v, wx, wy) {
  var f = Math.pow(2, v.zoom), x = wx * f - v.cx + v.texW / 2, y = wy * f - v.cy + v.texH / 2;
  if (v.rot) {
    var c = Math.cos(-v.rot), sn = Math.sin(-v.rot), dx = x - v.texW / 2, dy = y - v.texH / 2;
    x = v.texW / 2 + dx * c - dy * sn; y = v.texH / 2 + dx * sn + dy * c;
  }
  return { x: x, y: y };
}
// Screen px of a world anchor with the texture centre at c (x, y, scale k).
function labelScreen(v, c, wx, wy) {
  var t = labelTex(v, wx, wy);
  return { x: c.x + (t.x - v.texW / 2) * c.k, y: c.y + (t.y - v.texH / 2) * c.k };
}

// The box of a label (size w x h, anchor at ax, ay) for a candidate form.
function labelShape(ctx, S, c, form) {
  var tw = form === 'sym' ? 0 : labelTextW(ctx, c.text, c.size, c.bold);
  if (!c.sym) return { w: Math.ceil(tw) + S.pad * 2, h: c.size + S.pad * 2, ax: (Math.ceil(tw) + S.pad * 2) / 2, ay: (c.size + S.pad * 2) / 2 };
  var ib = S.sym + S.edge * 2;
  if (form === 'sym') return { w: ib, h: ib, ax: ib / 2, ay: ib / 2 };
  return { w: ib + Math.ceil(tw) + S.pad * 2, h: ib, ax: ib / 2, ay: ib / 2 };
}

function labelFits(B, b, placed, obstacles) {
  if (b.x < B.left + 4 || b.x + b.w > B.right - 4 || b.y < B.top + 4 || b.y + b.h > B.bottom - 4) return false;
  return !overlapsAny(placed, b) && !overlapsAny(obstacles, b);
}
function overlapsAny(boxes, b) {
  for (var i = 0; i < boxes.length; i++) {
    var o = boxes[i];
    if (b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h) return true;
  }
  return false;
}

// The tiles under texture view v that are decoded now (no fetch, no decode:
// this frame's decode pass already ran), and the texture rects of the
// missing ones (holes: a label already shown there is kept, its data is not
// in yet).
function labelTiles(env, v) {
  var G = tileGrid(env, v, v.texW, v.texH), detail = tileDetail(v.zoom), list = [], holes = [];
  for (var ty = G.ty0; ty <= G.ty1; ty++) {
    for (var tx = G.tx0; tx <= G.tx1; tx++) {
      var ox = Math.round(tx * G.size - G.x0), oy = Math.round(ty * G.size - G.y0);
      var t = maptiles.peek(G.dz, tx, ty, detail);
      if (t) list.push({ tile: t, ox: ox, oy: oy, size: G.size });
      if (!t || maptiles.peek.detail < detail) holes.push({ x: ox, y: oy, w: G.size, h: G.size });
    }
  }
  return { list: list, holes: holes };
}

// Lay the labels out for texture view v shown at c. obstacles: screen boxes
// no label may cover (curated pins, floating keys).
function layoutLabels(env, v, c, band, obstacles) {
  var ctx = env._ctx, S = maprender.labelSizes(_mapScale), f = Math.pow(2, v.zoom);
  var lt = labelTiles(env, v);
  var cands = lt.list.length ? maprender.collect(env, lt.list, { zoom: v.zoom, detailZoom: detailZoom(v.zoom), scale: _mapScale,
                                                                w: v.texW, h: v.texH }) : [];
  var prev = {};
  for (var i = 0; i < _labels.length; i++) if (_labels[i].vis) prev[_labels[i].base] = _labels[i];
  // World anchor of a texture point (unturned).
  function world(x, y) { return [(x - v.texW / 2 + v.cx) / f, (y - v.texH / 2 + v.cy) / f]; }
  var seen = {}, placed = [], out = [], order = [];
  for (var ci = 0; ci < cands.length; ci++) {
    var cd = cands[ci], pv = prev[cd.key];
    seen[cd.key] = 1;
    if (cd.sticky && !pv) continue;
    order.push({ c: cd, pv: pv });
  }
  // Shown before, no data now: kept as it was while its tile is still
  // loading, or up to two zooms out from the last zoom whose tiles had it (a lower
  // zoom's tiles leave minor streets out; the rank order drops them as
  // the map gets crowded).
  for (var pk in prev) {
    if (seen[pk]) continue;
    var p0 = prev[pk], t0 = labelTex(v, p0.wx, p0.wy), inHole = false;
    for (var hi = 0; hi < lt.holes.length && !inHole; hi++) {
      var h = lt.holes[hi];
      inHole = t0.x >= h.x && t0.x < h.x + h.w && t0.y >= h.y && t0.y < h.y + h.h;
    }
    if (inHole || v.zoom >= p0.dz - 2) order.push({ c: p0, pv: p0, keep: true });
  }
  order.sort(function (a, b) { return (a.pv ? 0 : 1) - (b.pv ? 0 : 1) || a.c.prio - b.c.prio; });
  for (var oi = 0; oi < order.length; oi++) {
    var it = order[oi], cd2 = it.c, pv2 = it.pv;
    // Where it may sit: the previous anchor's nearest segment for a street
    // shown before, else its segments longest first; a point otherwise.
    var spots;
    if (it.keep) spots = [[pv2.wx, pv2.wy]];
    else if (cd2.alts) {
      spots = [];
      for (var ai = 0; ai < cd2.alts.length; ai++) spots.push(world(cd2.alts[ai][0], cd2.alts[ai][1]));
      // Shown before: where it was (the street is still there), else its
      // segment nearest to that.
      if (pv2) {
        spots.sort(function (a, b) {
          return Math.abs(a[0] - pv2.wx) + Math.abs(a[1] - pv2.wy) - Math.abs(b[0] - pv2.wx) - Math.abs(b[1] - pv2.wy);
        });
        spots.length = Math.min(spots.length, 1);
        spots.unshift([pv2.wx, pv2.wy]);
      } else spots.length = Math.min(spots.length, 3);
    } else spots = [world(cd2.x, cd2.y)];
    var forms = it.keep ? [pv2.form] : !cd2.sym ? ['text'] : cd2.symOnly ? ['sym'] : ['full', 'sym'];
    var done = false;
    for (var si = 0; si < spots.length && !done; si++) {
      var sp = labelScreen(v, c, spots[si][0], spots[si][1]);
      for (var fi = 0; fi < forms.length && !done; fi++) {
        var shp = labelShape(ctx, S, cd2, forms[fi]);
        var b = { x: Math.round(sp.x - shp.ax), y: Math.round(sp.y - shp.ay), w: shp.w, h: shp.h };
        if (!labelFits(band, b, placed, obstacles)) continue;
        placed.push(b);
        var base = it.keep ? pv2.base : cd2.key;
        out.push({ base: base, node: labelNodeKey(base + '|' + forms[fi]),
                   kind: cd2.kind, text: cd2.text, sym: cd2.sym, size: cd2.size, bold: cd2.bold, form: forms[fi],
                   wx: spots[si][0], wy: spots[si][1], w: shp.w, h: shp.h, ax: shp.ax, ay: shp.ay,
                   prio: it.pv && !it.keep ? Math.min(cd2.prio, pv2.prio) : cd2.prio, vis: true, x: b.x, y: b.y,
                   dz: it.keep ? pv2.dz : v.zoom });
        done = true;
      }
    }
  }
  out.sort(function (a, b) { return a.prio - b.prio; });
  _labels = out;
}

// Move every label to its anchor with the texture centre at c; on a zoom out
// the lower ranked of two that now collide hides (and shows again if they
// part). No paint: one to() per label.
function moveLabels(env, c, duration) {
  if (!_labelView || !_labels.length) return;
  trackSync(env);
  _labelC = c;
  var B = _labelBand, shown = [], top = B.viewTop;
  for (var i = 0; i < _labels.length; i++) {
    var lb = _labels[i], sp = labelScreen(_labelView, c, lb.wx, lb.wy);
    var b = { x: Math.round(sp.x - lb.ax), y: Math.round(sp.y - lb.ay), w: lb.w, h: lb.h };
    var vis = labelFits(B, b, shown, B.avoid);
    if (vis) shown.push(b);
    lb.x = b.x; lb.y = b.y; lb.vis = vis;
    ui.to(env, lb.node, { cx: b.x + b.w / 2, cy: b.y + b.h / 2 - top, opacity: vis ? 1 : 0, duration: duration || 0 });
  }
}

function drawLabelNode(ctx, lb) {
  var S = maprender.labelSizes(_mapScale);
  ctx.setColor(THEME.bg);
  ctx.fillRect(0, 0, lb.w, lb.h);
  ctx.setColor(THEME.ink);
  if (lb.sym) {
    ctx.setFont(S.sym);
    var gw = ctx.measureText(lb.sym).width;
    ctx.fillText(lb.sym, Math.round(lb.ax - gw / 2), Math.round(lb.ay - S.sym / 2));
    if (lb.form === 'sym') return;
    ctx.setFont(lb.size, lb.bold ? 'bold' : undefined);
    ctx.fillText(lb.text, S.sym + S.edge * 2 + S.pad, Math.round((lb.h - lb.size) / 2));
    return;
  }
  ctx.setFont(lb.size, lb.bold ? 'bold' : undefined);
  ctx.fillText(lb.text, S.pad, S.pad);
}

// The label nodes for this frame's tree (children of the map view, over the
// tiles, under the floating keys).
function labelNodes(env) {
  var out = [], top = _labelBand ? _labelBand.viewTop : 0;
  for (var i = 0; i < _labels.length; i++) {
    (function (lb) {
      out.push(ui.canvas({ key: lb.node, parent: MAP_VIEW, x: lb.x, y: lb.y - top, w: lb.w, h: lb.h,
                           opacity: lb.vis ? 1 : 0, driven: ['cx', 'cy', 'opacity'],
                           deps: [lb.text, lb.size, lb.form, lb.w, lb.h, THEME.gen], transition: _UI_CUT,
                           draw: function (c) { drawLabelNode(c, lb); } }).enter({ opacity: lb.vis ? 1 : 0, scale: 1 }));
    })(_labels[i]);
  }
  return out;
}

// VSYNC: the tiles texture is a grid of CHUNK px squares fixed in the
// world at the view's zoom, one ui.canvas each, keyed by zoom and cell,
// under one group per zoom. A pan only moves them (a square keeps its
// texture while its deps hold) and paints the squares it uncovers. Squares
// paint about CHUNK_FRAME_MS a frame, the view's first, nearest the centre
// first; the rest come in the next frames. After a zoom the last complete
// group stays underneath, scaled to the new zoom, until the new one covers
// the view. INK, a turned view and the risk overlay keep the one texture
// (a turned square would not meet its neighbours).
var CHUNK = 512, CHUNK_FRAME_MS = 30;
// Right after a zoom, while the old zoom's squares stand in scaled (the
// backdrop) and no finger is down: a bigger share per frame, so the mix of
// old (stretched or shrunk) and new line widths lasts a few frames, not ~1 s.
// A shrunk backdrop (zoom out) is faded toward the paper: its dense streets
// at half size read as a dark patch next to the new squares otherwise.
var CHUNK_SWAP_MS = 60, BACKDROP_OUT_OPACITY = 0.5;
var _zg = null;          // the zoom's group {zk, zoom, cx, cy, list, full}
var _zb = null;          // the backdrop group, same shape, or null
var _zbTo = null;        // the backdrop's last transform
var _chunkDone = {};     // key -> the square as last painted
// Squares out of the tree keep their texture in the ui's spare pool (LRU,
// 32 MB) for a while: only the most recent CHUNK_SPARE count as painted.
var CHUNK_SPARE = 16, _chunkSeen = {}, _chunkTick = 0;
var _chunkMs = {};       // whole zoom -> running mean paint per square
var _chunkProf = { n: 0, ms: 0, tree: 0 };
function chunkSpecs(env, tv, texW, texH, m, W, viewH, labelBottom, backdrop, cover, fresh) {
  var C = CHUNK, wx0 = tv.cx - texW / 2, wy0 = tv.cy - texH / 2;
  var i0 = Math.floor(wx0 / C), i1 = Math.floor((wx0 + texW - 1) / C);
  var j0 = Math.floor(wy0 / C), j1 = Math.floor((wy0 + texH - 1) / C);
  var mc = env._ctx;
  mc.save();
  var pl = layoutPins(mc, tv, texW, texH, 0, labelBottom);
  mc.restore();
  // What a square costs is known only after; one of a zoom's dense squares
  // runs 10-40 ms on a phone, open water 1.
  var zk = tv.zoom.toFixed(4), est = Math.max(10, _chunkMs[Math.floor(tv.zoom)] || 15);
  var base = [zk, C, tv.bookmarks.length, directions.lineDeps(env), THEME.gen, _mapScale];
  // The GPS dot is in the deps of the squares it touches only: a fix
  // moving a few metres repaints those, not the map.
  var gpsOn = _gps.valid && !directions.isNav(env), gp = null, gR = 0;
  if (gpsOn) { gp = toScreen(_gps.lat, _gps.lon, tv.cx, tv.cy, tv.zoom, texW, texH); gR = gpsReach(env, tv); }
  var out = [], todo = [];
  // One frame: the squares' tiles are the texture's, reserved once.
  if (!_frameTiles.reserved) { maptiles.reserve(tileCount(env, tv, texW, texH)); _frameTiles.reserved = true; }
  for (var j = j0; j <= j1; j++) {
    for (var i = i0; i <= i1; i++) {
      var x = Math.round(i * C - wx0), y = Math.round(j * C - wy0);
      var sv = { zoom: tv.zoom, cx: i * C + C / 2, cy: j * C + C / 2, bookmarks: tv.bookmarks };
      var miss = drawTiles(null, env, sv, C, C, 0, 0, null), ready = _frameTiles.ready;
      // Pins on this square, where they sit on it.
      var pins = [];
      for (var p = 0; p < pl.placed.length; p++) {
        var pd = pl.placed[p], lb = pd.label;
        var bx0 = pd.x - 22, by0 = pd.y - 34, bx1 = pd.x + 22, by1 = pd.y + 14;
        if (lb) { bx0 = Math.min(bx0, lb.x - 2); by0 = Math.min(by0, lb.y - 2);
                  bx1 = Math.max(bx1, lb.x + lb.w + 2); by1 = Math.max(by1, lb.y + lb.h + 2); }
        if (bx1 <= x || bx0 >= x + C || by1 <= y || by0 >= y + C) continue;
        pins.push([pd.pin.name, Math.round(pd.x - x), Math.round(pd.y - y),
                   lb ? [Math.round(lb.x - x), Math.round(lb.y - y), lb.w, lb.h] : 0]);
      }
      var key = 'c' + zk + ':' + i + ':' + j;
      var gd = gp && gp.x + gR > x && gp.x - gR < x + C && gp.y + gR > y && gp.y - gR < y + C
        ? [_gps.lat, _gps.lon, _gps.acc] : 0;
      var deps = base.concat([i, j, ready, miss, pins, gd]), sig = JSON.stringify(deps);
      var c = { key: key, sig: sig, deps: deps, x: x - m, y: y - m, sv: sv, pins: { layout: pl, x: x, y: y } };
      var was = _chunkDone[key];
      if (was && was.sig === sig) { out.push(c); continue; }
      // _chunkDone forgets a square sooner than the ui frees its texture
      // (CHUNK_SPARE vs the 32 MB spare pool). Coming back with the same
      // deps, the reconcile binds that texture without calling draw, so the
      // square would never be marked painted: it stayed in todo, every frame
      // came back deferred and asked for the next one (a 60 fps JS loop on
      // an idle map after a few zooms in and out).
      if (uiCanvasPainted(env, 'root/map/' + key, deps)) { _chunkDone[key] = c; out.push(c); continue; }
      c.was = was || null;
      var dx = x + C / 2 - (m + W / 2), dy = y + C / 2 - (m + viewH / 2);
      c.vis = x < m + W && x + C > m && y < m + viewH && y + C > m;
      c.d = dx * dx + dy * dy;
      // Under no backdrop (cover: the view rect it fills): the paper shows
      // there, so it goes first.
      c.bare = !!cover && (x - m < cover.x0 || x - m + C > cover.x1 || y - m < cover.y0 || y - m + C > cover.y1);
      todo.push(c);
    }
  }
  todo.sort(function (a, b) {
    return (b.vis ? 1 : 0) - (a.vis ? 1 : 0) || (b.vis && b.bare ? 1 : 0) - (a.vis && a.bare ? 1 : 0) || a.d - b.d;
  });
  // fresh: the first frame of a zoom that lands with a backdrop under the
  // whole view (a pinch release, a -/+ step). That frame shows exactly what
  // the gesture left on screen, so it paints nothing new: it presents at
  // once, and the squares come from the next frame on.
  var budget = fresh ? 0 : backdrop && !_gest ? CHUNK_SWAP_MS : CHUNK_FRAME_MS;
  // Nothing under the view: its squares all paint now. A square painted
  // before (a tile has landed since, a pin moved) shows that until its turn.
  var spent = 0, deferred = false, visLeft = false;
  for (var t = 0; t < todo.length; t++) {
    var q = todo[t], must = q.vis && !backdrop && !q.was;
    if (!must && (t > 0 || fresh) && spent + est > budget) {
      deferred = true;
      if (q.was) out.push({ key: q.key, sig: q.was.sig, deps: q.was.deps, x: q.x, y: q.y, sv: q.was.sv, pins: q.was.pins });
      else if (q.vis) visLeft = true;
      continue;
    }
    spent += est;
    out.push(q);
  }
  return { list: out, deferred: deferred, full: !visLeft };
}
function chunkGroup(env, g, W, viewH) {
  return ui.group({ key: 'zg' + g.zk, parent: MAP_BODY, x: 0, y: 0, w: W, h: viewH,
                    driven: ['cx', 'cy', 'scale', 'opacity'], transition: _UI_CUT }, [])
         .enter({ opacity: 1, scale: 1 });
}
function chunkNode(env, c, gk) {
  return ui.canvas({
    key: c.key, parent: 'root/map/zg' + gk, x: c.x, y: c.y, w: CHUNK, h: CHUNK, zones: true,
    deps: c.deps, transition: _UI_CUT,
    draw: function (g) {
      var t0 = Date.now();
      g.setColor(THEME.bg);
      g.fillRect(0, 0, CHUNK, CHUNK);
      _frameTiles.until = 0;
      var zones = [];
      drawMapArea(g, env, c.sv, CHUNK, CHUNK, 0, CHUNK, zones, null, c.pins);
      for (var zi = 0; zi < zones.length; zi++) env.hitZone.apply(env, zones[zi]);
      var dt = Date.now() - t0, zf = Math.floor(c.sv.zoom);
      _chunkMs[zf] = _chunkMs[zf] == null ? dt : _chunkMs[zf] * 0.7 + dt * 0.3;
      _texPaintMs += dt;
      c.was = null;
      _chunkDone[c.key] = c;
      _chunkProf.n++; _chunkProf.ms += dt;
    }
  }).enter({ opacity: 1, scale: 1 });
}
// The tree's squares for view tv: the zoom's group, and under it the
// backdrop while the zoom's squares do not cover the view yet.
function chunkNodes(env, tv, texW, texH, m, W, viewH, labelBottom, repaint) {
  if (repaint || !_zg) {
    var zk = tv.zoom.toFixed(4);
    if (_zg && _zg.zk !== zk) {
      // The backdrop: the last group that covered the view.
      if (_zg.full) _zb = _zg;
      _zg = null;
    }
    if (_zb && _zb.zk === zk) _zb = null;
    // The backdrop's scale and the part of the view it fills (its squares
    // cover its own view plus the margin m).
    var bk = _zb ? Math.pow(2, tv.zoom - _zb.zoom) : 1, cover = null, bcx = 0, bcy = 0;
    if (_zb) {
      bcx = W / 2 + _zb.cx * bk - tv.cx; bcy = viewH / 2 + _zb.cy * bk - tv.cy;
      cover = { x0: bcx - (W / 2 + m) * bk, x1: bcx + (W / 2 + m) * bk, y0: bcy - (viewH / 2 + m) * bk, y1: bcy + (viewH / 2 + m) * bk };
    }
    var cs = chunkSpecs(env, tv, texW, texH, m, W, viewH, labelBottom, !!_zb, cover, !_zg && !!_zb && !_gest);
    var was = _zg;
    _zg = { zk: zk, zoom: tv.zoom, cx: tv.cx, cy: tv.cy, list: cs.list, full: cs.full };
    if (cs.full) _zb = null;
    if (cs.deferred) env.timeout(16);
    // A group that was the backdrop before goes back to rest.
    if (!was && _zbTo && _zbTo.zk === zk) ui.to(env, 'zg' + zk, { cx: W / 2, cy: viewH / 2, scale: 1, opacity: 1, duration: 0 });
    _zbTo = null;
    if (_zb) {
      _zbTo = { zk: _zb.zk, cx: bcx, cy: bcy, scale: bk, opacity: bk < 0.99 ? BACKDROP_OUT_OPACITY : 1, duration: 0 };
      ui.to(env, 'zg' + _zb.zk, _zbTo);
    }
    _texDrawnAt = Date.now();
    _texPaintMs = 0;
  }
  var nodes = [], gs = _zb ? [_zb, _zg] : [_zg], tick = ++_chunkTick;
  for (var gi = 0; gi < gs.length; gi++) {
    nodes.push(chunkGroup(env, gs[gi], W, viewH));
    for (var ci = 0; ci < gs[gi].list.length; ci++) {
      nodes.push(chunkNode(env, gs[gi].list[ci], gs[gi].zk));
      _chunkSeen[gs[gi].list[ci].key] = tick;
    }
  }
  var gone = [];
  for (var dk in _chunkDone) if (_chunkSeen[dk] !== tick) gone.push(dk);
  if (gone.length > CHUNK_SPARE) {
    gone.sort(function (a, b) { return (_chunkSeen[b] || 0) - (_chunkSeen[a] || 0); });
    for (var gk = CHUNK_SPARE; gk < gone.length; gk++) { delete _chunkDone[gone[gk]]; delete _chunkSeen[gone[gk]]; }
  }
  return nodes;
}

// PROFILE: ms per mapTree phase, logged for a slow frame.
var _phase = null;
function phase(k) {
  if (!_phase) return;
  var n = Date.now();
  _phase[k] = (_phase[k] || 0) + n - _phase.t; _phase.t = n;
}
var _labelLayer = false;  // names on the label layer (tree mode), not in the texture
function mapTree(env) {
  var W = env.w, s = env.state;
  if (PROFILE && (_chunkProf.n || _chunkProf.tree)) {
    env.log('map prof frame tree=' + _chunkProf.tree + 'ms squares=' + _chunkProf.n + ' paint=' + _chunkProf.ms + 'ms group=' + (_zg ? _zg.zk + (_zg.full ? '' : '+') : '-') + ' back=' + (_zb ? _zb.zk : '-'));
    _chunkProf = { n: 0, ms: 0, tree: 0 };
  }
  var tree0 = Date.now();
  _phase = PROFILE ? { t: tree0 } : null;
  mapFrameStart(env);
  phase('start');
  _labelLayer = true;
  var live = mapLive(env);
  // Decoding is the slow part (100ms+ for a downtown tile on a phone). On a
  // VSYNC host the finger moves the map through onInput, so a frame decodes
  // for a few ms and the rest continues next frame; e-ink frames are rare
  // and each one is a full refresh, so they decode more at once.
  _frameTiles = { until: Date.now() + (live ? 8 : 250), deferred: false, ready: 0 };
  var mc = env._ctx;
  mc.save();
  var L = mapLayout(mc, env, drawMapHeader(mc, env, s));
  mc.restore();
  _L = L;
  _mapRect = { top: L.viewTop, h: L.viewH };
  var tileStatus = maptiles.status(env);

  var m = live ? mapMargin(env) : 0, texW = W + 2 * m, texH = L.viewH + 2 * m;
  var texLabelBottom = L.labelBottom - (L.viewTop - m), texLabelTop = L.mapTop - (L.viewTop - m);
  if (_holdUntil && Date.now() >= _holdUntil) _holdUntil = 0;
  // A live pinch: when the fingers pause with its zoom PINCH_REBASE_DZ or
  // more from the texture's, the texture is redrawn at the pinch's zoom (tv,
  // the view it shows) and the body rebased onto it, so the map under the
  // fingers gains real detail instead of stretching. The next tile level in
  // the direction of the pinch (nb) is fetched and decoded with what is left
  // of the frame's budget.
  var tv = s, nb = null, rebased = false, pg = live && _gest && _gest.pinch ? _gest : null;
  var still = pg && Date.now() - pg.moveAt >= PINCH_STILL_MS;
  if (pg) {
    var pn = pinchStep(s, pg.k), cur = pg.tex ? pg.tex.n : 0;
    var far = Math.abs(pn - cur) > PINCH_REBASE_DZ;
    if (far && still) {
      pg.tex = { n: pn, K: Math.pow(2, pn), fx: pg.fx, fy: pg.fy, view: pinchView(env, s, pg, pn) };
      cur = pn; rebased = true; far = false; pg.far = false;
    }
    if (pg.tex) tv = pg.tex.view;
    // Decoded ahead: the zoom a rebase is waiting on (the fingers still
    // moving), else one level on in the pinch's direction (the next tiles).
    var lk = Math.log(pg.k) / Math.LN2;
    var nn = far ? pn : pinchStep(s, Math.pow(2, lk > cur ? cur + 1 : cur - 1));
    if (Math.abs(nn - cur) > 1e-6) nb = pinchView(env, s, pg, nn);
    if (far) env.timeout(PINCH_STILL_MS);
  }
  // A finger down or a pinch settling keeps the texture it started on (a
  // pinch: the one at its current zoom). Else decode this frame's share
  // first: the canvas repaints when the view moved or another tile became
  // ready, and draws only what is ready now.
  // A texture repaint is a few hundred ms of drawing; mid-pinch only a new
  // zoom repaints at once, more tiles ready at most every PINCH_REPAINT_MS.
  var pinchStale = pg && (rebased || (still && Date.now() - _texDrawnAt >= PINCH_REPAINT_MS));
  // A moving pinch decodes (its frame's budget) but keeps the texture.
  var repaint = !(_gest || _holdUntil) || !_tilesDeps || pinchStale;
  if (repaint || pg) {
    maptiles.reserve(tileCount(env, tv, texW, texH) + (nb ? tileCount(env, nb, texW, texH) : 0));
    _frameTiles.reserved = true;
    var miss = drawTiles(null, env, tv, texW, texH, 0, 0, null);
    phase('decode');
    var ready = _frameTiles.ready;
    if (nb) { drawTiles(null, env, nb, texW, texH, 0, 0, null); phase('decodeNext'); }
  }
  if (repaint) {
    _lastMissing = miss;
    _tilesDeps = [tv.zoom, tv.cx, tv.cy, texW, texH, L.mapTop, texLabelBottom, _pinsKey, _placePin,
                  ready, _lastMissing, _gps.valid ? [_gps.lat, _gps.lon, _gps.acc] : 0,
                  s.bookmarks.length, directions.lineDeps(env), _viewRot, riskDeps(env)];
  }
  // Labels: laid out again when the texture shows another view or more
  // tiles, at the transform the texture is shown with (after a rebase too).
  var restC = { x: W / 2, y: L.viewTop + L.viewH / 2, k: 1 };
  var labelC = pg ? gestureCardCenter(env, pg) : _gest ? gestureCardCenter(env, _gest) : restC;
  _labelBand = { top: L.mapTop, bottom: L.labelBottom, left: 0, right: W, avoid: controlBoxes(env, L, 0, 0), viewTop: L.viewTop };
  var labelsLaid = false;
  if (repaint) {
    var lkey = JSON.stringify([tv.zoom, tv.cx, tv.cy, texW, texH, ready, _lastMissing, _viewRot, _pinsKey, _placePin ? 1 : 0,
                               L.mapTop, L.labelBottom, L.viewTop, env.h, THEME.gen]);
    if (lkey !== _labelLayoutKey) {
      _labelLayoutKey = lkey;
      var lt0 = Date.now();
      _labelView = { cx: tv.cx, cy: tv.cy, zoom: tv.zoom, texW: texW, texH: texH, rot: _viewRot };
      // Curated pins and their labels outrank base-map names.
      mc.save();
      var pl = layoutPins(mc, tv, texW, texH, 0, texLabelBottom), obst = _labelBand.avoid.slice();
      mc.restore();
      for (var pb = 0; pb < pl.boxes.length; pb++) {
        var bx = pl.boxes[pb];
        obst.push({ x: labelC.x + (bx.x - texW / 2) * labelC.k, y: labelC.y + (bx.y - texH / 2) * labelC.k, w: bx.w * labelC.k, h: bx.h * labelC.k });
      }
      // The centre crosshair (keyboard hosts) stays clear at rest.
      if (!L.touch) { var ch = uiPx(env, 16); obst.push({ x: W / 2 - ch, y: L.viewTop + L.viewH / 2 - ch, w: 2 * ch, h: 2 * ch }); }
      mc.save();
      layoutLabels(env, _labelView, labelC, _labelBand, obst);
      mc.restore();
      labelsLaid = true;
      phase('labels');
      if (PROFILE) env.log('map prof labels layout ' + (Date.now() - lt0) + 'ms n=' + _labels.length + ' z' + tv.zoom);
    }
  }
  // The body moves onto a new texture only once that texture is painted
  // (bodyAfter, at the end): moved first, the old texture would show at the
  // new transform for the whole paint, a jump to the wrong zoom.
  var bodyAfter = null;
  if (rebased) bodyAfter = function () { moveBody(env, gestureCardCenter(env, pg), 0); };
  // Mid-pinch tiles still decoding: come back for them.
  if (pg && !pinchStale && _lastMissing) env.timeout(still ? PINCH_REPAINT_MS : PINCH_STILL_MS);
  // The rest of a deferred decode, soon: input runs in between.
  if (_frameTiles.deferred) env.timeout(live ? 16 : 50);

  var nodes = [];
  nodes.push(ui.group({ key: 'view', x: 0, y: L.viewTop, w: W, h: L.viewH,
                        clip: { x: 0, y: 0, w: W, h: L.viewH }, transition: _UI_CUT }, [])
             .enter({ opacity: 1, scale: 1 }));
  nodes.push(ui.group({ key: 'body', parent: MAP_VIEW, x: 0, y: 0, w: W, h: L.viewH,
                        driven: ['cx', 'cy', 'scale', 'opacity'], transition: _UI_CUT }, [])
             .enter({ opacity: 1, scale: 1 }));
  // The body sits at rest unless a gesture holds it (moveBody); a gesture
  // that ended, or a new rest (rotation, inset), goes straight back.
  var rest = W + ',' + L.viewH;
  if (!_gest && !_holdUntil && (_bodyOff || _bodyRest !== rest)) {
    if (_bodyRest !== null) bodyAfter = function () {
      ui.to(env, 'body', { cx: W / 2, cy: L.viewH / 2, scale: 1, duration: 0 });
      moveLabels(env, restC, 0);
    };
    _bodyOff = false;
  }
  _bodyRest = rest;
  var chunked = live && !_viewRot && !riskShown(env, tv);
  if (chunked) {
    // A gesture holding the view keeps the squares it started on.
    nodes = nodes.concat(chunkNodes(env, tv, texW, texH, m, W, L.viewH, texLabelBottom, repaint));
    phase('squares');
  } else {
  _zg = _zb = _zbTo = null;
  nodes.push(ui.canvas({
    key: 'tiles', parent: MAP_BODY, x: -m, y: -m, w: texW, h: texH, zones: true,
    deps: _tilesDeps, transition: _UI_CUT,
    draw: function (c) {
      c.setColor(THEME.bg);
      c.fillRect(0, 0, texW, texH);
      // Only the tiles decoded above: what the deps say is on it.
      _frameTiles.until = 0;
      var zones = [];
      _texDrawnAt = Date.now();
      drawMapArea(c, env, tv, texW, texH, 0, texLabelBottom, zones, { top: texLabelTop, left: m, right: m + W,
                                                                avoid: controlBoxes(env, L, m, m - L.viewTop) });
      _texPaintMs = Date.now() - _texDrawnAt;
      for (var zi = 0; zi < zones.length; zi++) env.hitZone.apply(env, zones[zi]);
    }
  }).enter({ opacity: 1, scale: 1 }));
  }

  nodes = nodes.concat(labelNodes(env));

  // Floating controls over the map, transparent elsewhere.
  nodes.push(ui.canvas({
    key: 'ui', x: 0, y: 0, w: W, h: env.h, z: 1, origin: 'widget', zones: true,
    deps: [uiViewDeps(env, s), _lastMissing ? 1 : 0, tileStatus.error || '', tileStatus.attribution,
           _gps.valid, !!(_pins && _pins.length), W, env.h, L.mapTop, L.controlY, L.btnSz, L.locateW, L.touch,
           directions.uiDeps(env), _card ? _card.name : 0, riskUiDeps(env),
           Date.now() < _locMsgUntil ? _locMsg : ''],
    transition: _UI_CUT,
    draw: function (c) { drawMapOverlays(c, env, s, L, _lastMissing, tileStatus); }
  }).enter({ opacity: 1, scale: 1 }));
  var tree = ui.zstack({ key: 'map' }, nodes);
  if (bodyAfter) {
    // Paint the tiles texture now (the reconcile finds it and only binds
    // it): a paint swaps the texture in when it is done, so the body moves
    // right after, in the same instant, not before a 100-300 ms paint.
    var pw0 = Date.now();
    uiPrewarm(env, tree);
    phase('prewarm');
    if (PROFILE) env.log('map prof prewarm ' + (Date.now() - pw0) + 'ms (draw ' + _texPaintMs + 'ms) ' + texW + 'x' + texH);
    bodyAfter();
  }
  // Labels kept from the last layout go where the new one put them (new
  // ones are created there by the reconcile).
  if (labelsLaid) moveLabels(env, labelC, 0);
  trackDeclare(env, L);
  _chunkProf.tree = Date.now() - tree0;
  if (PROFILE) { phase('end'); if (Date.now() - tree0 > 30) env.log('map prof phases ' + JSON.stringify(_phase) + ' tiles ' + JSON.stringify(maptiles.stats())); }
  return tree;
}

// Header row: title, back, zoom level and the GPS dot. Returns its bottom.
function drawMapHeader(ctx, env, s) {
  // No header bar: the map runs to the top edge, under the floating Back key
  // and zoom plate drawMapTopControls paints with the other overlays.
  // Returns where the map starts (the status-bar/cutout inset, 0 embedded).
  return uiHeaderTopInset(env);
}

// Touch hosts (no hardware keyboard, not e-ink) get a phone map's chrome:
// one top bar (Back joined to the search field) and one locate key bottom
// right; zoom is pinch, double-tap (in) and two-finger tap (out). Keyboard
// and e-ink hosts (Minimal Phone, Kindle) get corner clusters: Back and
// Search on top, locate bottom left, + over - bottom right.
function mapTouchUI(env) {
  var sc = env.screen, sys = env.system, caps = env.capabilities;
  if (sc && sc.eink) return false;
  if (sys && sys.hardwareKeyboard != null) return sys.hardwareKeyboard === false;
  return !!(caps && caps.hardwareKeyboard === false && caps.touch !== false);
}

// Color map (parks, water, the you-are-here dot) on a color panel only.
function mapColor(env) { return !!(env.screen && env.screen.eink === false); }

// ---- scale bar ------------------------------------------------------------
// Metres per screen px at the view's centre, and a round distance that fits
// in maxPx: metric, or feet/miles while the map shows the US.
var SCALE_M = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000];
var SCALE_FT = [10, 20, 50, 100, 200, 500, 1000, 2000];
var SCALE_MI = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500];
function inUS(lat, lon) {
  return (lat > 24 && lat < 50 && lon > -125 && lon < -66) ||
         (lat > 51 && lat < 72 && lon > -170 && lon < -129) ||
         (lat > 18 && lat < 23 && lon > -161 && lon < -154);
}
function scaleBarSpec(s, maxPx) {
  var lat = y2lat(s.cy, s.zoom), lon = x2lon(s.cx, s.zoom);
  var mpp = 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, s.zoom) / _mapScale;
  var best = null, i;
  if (inUS(lat, lon)) {
    for (i = 0; i < SCALE_FT.length; i++) {
      var f = SCALE_FT[i] * 0.3048 / mpp;
      if (f <= maxPx) best = { px: f, label: SCALE_FT[i] + ' ft' };
    }
    for (i = 0; i < SCALE_MI.length; i++) {
      var mi = SCALE_MI[i] * 1609.344 / mpp;
      if (mi <= maxPx && (!best || mi > best.px)) best = { px: mi, label: SCALE_MI[i] + ' mi' };
    }
  } else {
    for (i = 0; i < SCALE_M.length; i++) {
      var m = SCALE_M[i] / mpp;
      if (m <= maxPx) best = { px: m, label: SCALE_M[i] >= 1000 ? (SCALE_M[i] / 1000) + ' km' : SCALE_M[i] + ' m' };
    }
  }
  return best || { px: SCALE_M[0] / mpp, label: SCALE_M[0] + ' m' };
}
// What of the view the floating controls show: the scale bar and whether
// the risk toggle applies. Not the raw zoom and centre: this canvas is the
// whole screen, so repainting it on every pan and pinch put a 2 MPx texture
// upload (13-26 ms on a Nexus 5X) on the frame a zoom lands. Directions draw
// from the view itself, so they keep it.
function uiViewDeps(env, s) {
  if (directions.uiDeps(env)) return [s.zoom, s.cx, s.cy];
  var sb = scaleBarSpec(s, scaleBarMax(env));
  return [sb.label, Math.round(sb.px), risk.covers(env, y2lat(s.cy, s.zoom), x2lon(s.cx, s.zoom)) ? 1 : 0];
}
function scaleBarMax(env) { return Math.round(Math.min(env.w * 0.3, uiPx(env, 120))); }
function scaleBarH(env) { return mapLineH(FONT.small) + uiPx(env, 8) + Math.floor(GAP / 2); }

// Text with a thin paper halo, so it reads over any part of the map without
// a plate behind it.
function haloText(ctx, env, text, x, y) {
  var h = Math.max(1, Math.round(uiLine(env, 2) / 2));
  ctx.setColor(THEME.bg);
  for (var dy = -h; dy <= h; dy += h)
    for (var dx = -h; dx <= h; dx += h) if (dx || dy) ctx.fillText(text, x + dx, y + dy);
  ctx.setColor(THEME.ink);
  ctx.fillText(text, x, y);
}

// The scale: its label over a bare bar with end ticks, no plate (a paper
// halo keeps both legible). align 'left' puts its left edge at x, 'center'
// its middle. Returns its width.
function drawScaleBar(ctx, env, s, x, y, align) {
  var spec = scaleBarSpec(s, scaleBarMax(env)), lw = uiLine(env, 2), tick = uiPx(env, 6);
  var hl = Math.max(1, Math.round(lw / 2));
  ctx.setFont(FONT.small);
  var tw = ctx.measureText(spec.label).width, bw = Math.round(spec.px);
  var w = Math.max(bw, tw), h = scaleBarH(env);
  if (align === 'center') x -= Math.round(w / 2);
  var bx = align === 'center' ? x + Math.round((w - bw) / 2) : x;
  haloText(ctx, env, spec.label, align === 'center' ? x + Math.round((w - tw) / 2) : x, y);
  var by = y + h - lw - hl;
  ctx.setColor(THEME.bg);
  ctx.fillRect(bx - hl, by - hl, bw + 2 * hl, lw + 2 * hl);
  ctx.fillRect(bx - hl, by - tick + lw - hl, lw + 2 * hl, tick + 2 * hl);
  ctx.fillRect(bx + bw - lw - hl, by - tick + lw - hl, lw + 2 * hl, tick + 2 * hl);
  ctx.setColor(THEME.ink);
  ctx.fillRect(bx, by, bw, lw);
  ctx.fillRect(bx, by - tick + lw, lw, tick);
  ctx.fillRect(bx + bw - lw, by - tick + lw, lw, tick);
  return w;
}

// ---- touch chrome ---------------------------------------------------------
function mapPressed(env, x, y, w, h, id) { return pressing(env, x, y, w, h) || pressedId(env, id); }

// Floating key (Round 4, a content app's control): square, an opaque
// THEME.bg plate with a plain 2px ink edge, inverted while pressed, like
// the camera's keys; glyph(ctx, cx, cy, r) draws in the current color.
function drawMapKey(ctx, env, x, y, d, id, glyph) {
  var r = d / 2, lw = uiLine(env, 2), on = mapPressed(env, x, y, d, d, id);
  ctx.setColor(THEME.ink);
  ctx.fillRect(x, y, d, d);
  if (!on) { ctx.setColor(THEME.bg); ctx.fillRect(x + lw, y + lw, d - 2 * lw, d - 2 * lw); }
  ctx.setColor(on ? THEME.bg : THEME.ink);
  glyph(ctx, x + r, y + r, r);
  ctx.setColor(THEME.ink);
  env.hitZone(x, y, d, d, id);
}
function glyphIcon(env, name, k) {
  return function (ctx, cx, cy, r) {
    var g = Math.round(Math.max(uiPx(env, 24), r * 0.85) * (k || 1));
    drawIcon(ctx, name, Math.round(cx - g / 2), Math.round(cy - g / 2), g, g);
  };
}
// + or -: bars 20 dp long, uiLine(2) thick.
function glyphPlusMinus(env, plus) {
  return function (ctx, cx, cy, r) {
    var a = Math.round(Math.max(uiPx(env, 20), r * 0.7) / 2), t = uiLine(env, 2);
    ctx.fillRect(cx - a, cy - Math.floor(t / 2), 2 * a, t);
    if (plus) ctx.fillRect(cx - Math.floor(t / 2), cy - a, t, 2 * a);
  };
}
// The locate target, 24 dp across (more in a bigger key).
function glyphLocate(env) {
  return function (ctx, cx, cy, r) {
    var lw = uiLine(env, 2), gs = Math.max(uiPx(env, 24), Math.round(r * 0.85)), rr = Math.round(gs * 0.3);
    ctx.setLineWidth(lw);
    ctx.drawCircle(cx, cy, rr);
    ctx.setLineWidth(1);
    ctx.fillCircle(cx, cy, Math.max(2, Math.round(rr * 0.4)));
    var a = Math.round(gs / 2) - rr;
    ctx.fillRect(cx - lw / 2, cy - rr - a, lw, a); ctx.fillRect(cx - lw / 2, cy + rr, lw, a);
    ctx.fillRect(cx - rr - a, cy - lw / 2, a, lw); ctx.fillRect(cx + rr, cy - lw / 2, a, lw);
  };
}
function glyphText(text) {
  return function (ctx, cx, cy) {
    ctx.setFont(FONT.small, 'bold');
    var m = ctx.measureText(text);
    ctx.fillText(text, cx - Math.round(m.width / 2), cy - Math.round(m.height / 2));
  };
}

// The top bar (touch): a square Back key joined to a square-cornered field
// (the two share one 2px edge, like joined keys), the search glyph on its
// right; a tap on the field opens search (app.mapsearch).
function drawSearchField(ctx, env, L) {
  var f = L.search, y = f.y, h = f.h, lw = uiLine(env, 2);
  drawMapKey(ctx, env, f.x, y, h, 'back_btn', glyphIcon(env, 'back'));
  var x = f.x + h - lw, w = f.x + f.w - x, on = mapPressed(env, x + lw, y, w - lw, h, 'search_btn');
  ctx.setColor(THEME.ink);
  ctx.fillRect(x, y, w, h);
  if (!on) { ctx.setColor(THEME.bg); ctx.fillRect(x + lw, y + lw, w - 2 * lw, h - 2 * lw); }
  ctx.setColor(on ? THEME.bg : THEME.ink);
  // The search icon has a wide inner margin: a larger box gives the same 24 dp glyph.
  var gs = Math.round(uiPx(env, 24) * 1.45);
  drawIcon(ctx, 'search', Math.round(x + w - h / 2 - gs / 2), Math.round(y + (h - gs) / 2), gs, gs);
  ctx.setFont(FONT.body);
  var tx = x + PAD, tw = w - PAD - h;
  if (!on) ctx.setColor(mapColor(env) ? '#5E5A55' : THEME.ink);
  ctx.fillText('Search here', tx, y + Math.floor((h - ctx.measureText('Search here').height) / 2), tw);
  ctx.setColor(THEME.ink);
  env.hitZone(x + lw, y, w - lw, h, 'search_btn');
}

// Risk toggle plate; right edge at rx, top at y.
function drawRiskToggle(ctx, env, s, rx, y) {
  if (!risk.covers(env, y2lat(s.cy, s.zoom), x2lon(s.cx, s.zoom))) return;
  ctx.setFont(FONT.small);
  var on = s.riskOn !== false, rt = on ? 'Risk on' : 'Risk off';
  var ph = mapLineH(FONT.small) + GAP, rw = ctx.measureText('Risk off').width + GAP * 2, x = rx - rw;
  mapFloatingPlate(ctx, env, x, y, rw, ph);
  if (on) { ctx.setColor(THEME.ink); ctx.fillRect(x, y, rw, ph); ctx.setColor(THEME.bg); }
  ctx.setLineWidth(RULE); ctx.strokeRect(x, y, rw, ph); ctx.setLineWidth(1);
  ctx.fillText(rt, x + Math.floor((rw - ctx.measureText(rt).width) / 2), y + Math.floor((ph - ctx.measureText(rt).height) / 2));
  ctx.setColor(THEME.ink);
  // A taller zone than the plate: a 72px target.
  env.hitZone(x - GAP, y - GAP, rw + GAP, Math.max(uiTouchSize(env, 72, { min: 72 }), ph + GAP * 2), 'risk_toggle');
}

// Top controls. Touch: the joined Back + search bar (risk toggle under
// it). Keys: Back top left, the Search key top right, risk toggle under it.
function drawMapTopControls(ctx, env, s, L) {
  var W = env.w;
  if (L.touch) {
    drawSearchField(ctx, env, L);
    drawRiskToggle(ctx, env, s, W - L.inset, L.search.y + L.search.h + GAP);
    return;
  }
  // Corner keys stand alone on e-ink: a bigger glyph than the touch bar's.
  drawMapKey(ctx, env, L.back.x, L.back.y, L.keyD, 'back_btn', glyphIcon(env, 'back', 1.3));
  drawMapKey(ctx, env, L.searchKey.x, L.searchKey.y, L.keyD, 'search_btn', glyphIcon(env, 'search', 1.6));
  drawRiskToggle(ctx, env, s, W - L.inset, L.searchKey.y + L.keyD + GAP);
}

// The bottom keys and the scale/credit/status block. Touch: locate bottom
// right, scale + credit bottom left. Keys: locate (Fit over it) bottom
// left, + over - bottom right, scale + credit bottom centre.
function drawMapBottomControls(ctx, env, s, L, status) {
  var W = env.w, d = L.keyD, lineH = mapLineH(FONT.small), centre = !L.touch;
  var bx = centre ? Math.round(W / 2) : L.inset;
  if (status) {
    ctx.setFont(FONT.small);
    status = truncateText(ctx, status, L.textW);
    var sw = ctx.measureText(status).width, sx = centre ? bx - Math.round(sw / 2) : bx;
    ctx.setColor(THEME.bg);
    ctx.fillRect(sx - 2, L.statusY - 2, sw + 4, lineH + 4);
    ctx.setColor(THEME.ink);
    ctx.fillText(status, sx, L.statusY);
  }
  drawScaleBar(ctx, env, s, bx, L.scaleY, centre ? 'center' : 'left');
  ctx.setFont(FONT.tiny);
  var credit = L.credit, cw = ctx.measureText(credit).width;
  haloText(ctx, env, credit, centre ? bx - Math.round(cw / 2) : bx, L.creditY);
  ctx.setFont(FONT.body);
  if (L.fit) drawMapKey(ctx, env, L.fit.x, L.fit.y, d, 'fit_btn', glyphText('Fit'));
  if (L.zoomIn) drawMapKey(ctx, env, L.zoomIn.x, L.zoomIn.y, d, 'zoom_in', glyphPlusMinus(env, true));
  if (L.zoomOut) drawMapKey(ctx, env, L.zoomOut.x, L.zoomOut.y, d, 'zoom_out', glyphPlusMinus(env, false));
  drawMapKey(ctx, env, L.locate.x, L.locate.y, d, 'locate_btn', glyphLocate(env));
}

// Rects the floating controls cover, as label boxes in a canvas whose origin
// is at screen (-dx, -dy): no tile label under a key.
function controlBoxes(env, L, dx, dy) {
  var W = env.w, H = env.h, d = L.keyD, out = [], riskH = mapLineH(FONT.small) + GAP * 2;
  function add(x, y, w, h) { out.push({ x: x + dx, y: y + dy, w: w, h: h }); }
  // The status / scale / credit block.
  var top = L.statusY - GAP, bw = Math.min(L.textW, Math.max(scaleBarMax(env), uiPx(env, 160))) + GAP * 2;
  if (L.touch) {
    add(L.search.x, L.search.y, L.search.w, L.search.h + riskH);
    add(L.locate.x - GAP, L.locate.y - GAP, W - L.locate.x + GAP, H - L.locate.y + GAP);
    add(0, top, L.inset + bw, H - top);
  } else {
    add(L.back.x, L.back.y, d, d);
    add(L.searchKey.x - GAP, L.searchKey.y, W - L.searchKey.x + GAP, d + riskH);
    var lt = L.fit ? L.fit.y : L.locate.y, rt = L.zoomIn.y;
    add(0, lt - GAP, L.locate.x + d + GAP, H - lt + GAP);
    add(L.zoomIn.x - GAP, rt - GAP, W - L.zoomIn.x + GAP, H - rt + GAP);
    add(Math.round(W / 2 - bw / 2), top, bw, H - top);
  }
  return out;
}

// Centre crosshair, scaled, with a thin paper halo so it reads on a road.
function drawCrosshair(ctx, env, cx, cy) {
  var a = uiPx(env, 8), t = uiLine(env, 2), h = Math.max(1, Math.round(t / 2));
  ctx.setColor(THEME.bg);
  ctx.fillRect(cx - a - h, cy - t / 2 - h, 2 * a + 2 * h, t + 2 * h);
  ctx.fillRect(cx - t / 2 - h, cy - a - h, t + 2 * h, 2 * a + 2 * h);
  ctx.setColor(THEME.ink);
  ctx.fillRect(cx - a, cy - t / 2, 2 * a, t);
  ctx.fillRect(cx - t / 2, cy - a, t, 2 * a);
}

// You are here: a dot in a white ring (blue on color) and, when the fix is
// rough, a ring as wide as its accuracy.
// How far from its centre the GPS dot draws (the accuracy ring included).
function gpsReach(env, s) {
  var r = uiPx(env, 12);
  if (!_gps.acc) return r;
  var mpp = 156543.03392 * Math.cos(_gps.lat * Math.PI / 180) / Math.pow(2, s.zoom) / _mapScale;
  var ar = Math.round(_gps.acc / mpp);
  return ar < Math.max(env.w, env.h) ? Math.max(r, ar + uiLine(env, 2)) : r;
}

function drawYouAreHere(ctx, env, s, x, y) {
  var r = uiPx(env, 9), color = mapColor(env), dot = color ? '#1A73E8' : THEME.ink;
  if (_gps.acc) {
    var mpp = 156543.03392 * Math.cos(_gps.lat * Math.PI / 180) / Math.pow(2, s.zoom) / _mapScale;
    var ar = Math.round(_gps.acc / mpp);
    if (ar > r * 1.5 && ar < Math.max(env.w, env.h)) {
      if (color) {
        ctx.setColor(dot); ctx.setAlpha(0.14); ctx.fillCircle(x, y, ar); ctx.setAlpha(1);
        ctx.setColor('#7FA9EC');
      } else ctx.setColor(THEME.ink);
      ctx.setLineWidth(uiLine(env, color ? 1 : 2));
      ctx.drawCircle(x, y, ar);
      ctx.setLineWidth(1);
    }
  }
  ctx.setColor(color ? THEME.bg : THEME.ink);
  ctx.fillCircle(x, y, r + uiLine(env, 2));
  ctx.setColor(color ? dot : THEME.bg);
  ctx.fillCircle(x, y, color ? r : r - uiLine(env, 2));
  if (!color) { ctx.setColor(THEME.ink); ctx.fillCircle(x, y, Math.round(r * 0.45)); }
  ctx.setColor(THEME.ink);
}

// mapTop/mapH: the safe band the controls sit in (below the status bar or
// cutout). viewTop/viewH: the map itself, the whole screen.
// btnSz/controlY/locateW/left- and rightControlX: the bottom row the place
// card, the risk card and directions lay their buttons on.
function mapLayout(ctx, env, hdrY) {
  var W = env.w, H = env.h;
  var L = { mapTop: hdrY, mapH: Math.max(120, H - hdrY), viewTop: 0, viewH: Math.max(120, H), btnSz: mapButtonSize(env) };
  // Wide enough for the label: "Locate" at body size outgrows 1.35 keys on
  // a 420dpi panel.
  ctx.setFont(FONT.body);
  L.locateW = Math.max(Math.ceil(L.btnSz * 1.35), Math.ceil(ctx.measureText('Locate').width) + GAP * 3);
  L.inset = uiFooterHorizontalInset(env);
  L.controlY = Math.max(L.mapTop + GAP, H - uiFooterBottomPad(env) - L.btnSz);
  L.leftControlX = L.inset;
  L.rightControlX = W - L.inset - L.locateW - L.btnSz - GAP;
  L.touch = mapTouchUI(env);
  L.creditH = mapLineH(FONT.tiny);
  L.credit = '';
  // Floating keys: Round 4 squares, 56 dp, never under the touch minimum
  // (72 px at scale 1).
  var tmin = Math.max(72, uiMinTouchPx(env));
  // Keys hosts keep the btnSz the card and directions rows use.
  var d = L.keyD = Math.max(tmin, uiPx(env, 56), mapTouchUI(env) ? 0 : L.btnSz), bot = H - uiFooterBottomPad(env), top = L.mapTop + GAP;
  // Scale bar and credit at the bottom (credit under the scale), the status
  // line over them.
  L.creditY = bot - L.creditH;
  L.scaleY = L.creditY - Math.floor(GAP / 2) - scaleBarH(env);
  L.statusY = L.scaleY - mapLineH(FONT.small) - GAP;
  L.labelBottom = bot - GAP;
  if (L.touch) {
    // Layout C: the joined Back + search bar across the top, locate bottom
    // right in thumb reach, its right edge on the bar's. Zoom is gestures.
    L.search = { x: L.inset, y: top, w: W - 2 * L.inset, h: d };
    L.locate = { x: W - L.inset - d, y: bot - d };
    L.textW = L.locate.x - GAP - L.inset;
  } else {
    // Layout D: corner clusters. Back top left, Search top right; locate
    // (Fit over it with pins) bottom left, + over - bottom right; scale and
    // credit centred between them.
    L.back = { x: L.inset, y: top };
    L.searchKey = { x: W - L.inset - d, y: top };
    L.locate = { x: L.inset, y: bot - d };
    if (_pins && _pins.length) L.fit = { x: L.inset, y: L.locate.y - GAP - d };
    L.zoomOut = { x: W - L.inset - d, y: bot - d };
    L.zoomIn = { x: L.zoomOut.x, y: L.zoomOut.y - GAP - d };
    L.textW = W - 2 * (L.inset + d + GAP * 2);
  }
  return L;
}

// Tiles, GPS dot, bookmarks and curated pins for a w x h view centered on
// (s.cx, s.cy), its top edge at `top`. Pin tap zones go to `zones` as
// [x, y, w, h, id] in the same coordinates. Returns tiles still missing.
// Labels stay inside lab {top, left, right} (default the whole canvas below
// top) and above labelBottom.
var _lab = null;
// pins {layout, x, y}: a chunk of a bigger texture (chunkNode) draws the
// pins laid out over the whole texture, shifted by -x, -y.
function drawMapArea(ctx, env, s, w, h, top, labelBottom, zones, lab, pins) {
  _lab = lab || { top: top, left: 0, right: w };
  // Curated pins outrank base-map text (as in Google Maps): place every pin
  // marker and label first, then the tile labels skip whatever they would hit.
  var pinLayout = pins ? pins.layout : layoutPins(ctx, s, w, h, top, labelBottom);
  var pdx = pins ? -pins.x : 0, pdy = pins ? -pins.y : 0;
  var pinBoxes = pins ? [] : pinLayout.boxes.slice();
  // The floating keys at the top: no tile label under them.
  if (_lab.avoid) pinBoxes = pinBoxes.concat(_lab.avoid);
  _prof = PROFILE ? {} : null;
  var pt0 = Date.now(), ds = PROFILE ? maptiles.stats().decodeMs : 0;
  var missing = drawTiles(ctx, env, s, w, h, top, labelBottom, pinBoxes, _lab);
  if (_prof) {
    var parts = [];
    for (var pk in _prof) parts.push(pk + '=' + _prof[pk]);
    env.log('map prof z' + s.zoom + ' ' + w + 'x' + h + ' paint=' + (Date.now() - pt0) + 'ms ' + parts.join(' ') +
            ' missing=' + missing + ' decodeTotal=' + maptiles.stats().decodeMs + 'ms/' + maptiles.stats().decoded);
    _prof = null;
  }
  drawRisk(ctx, env, s, w, h, top);
  directions.drawLine(ctx, env, s, w, h, top);

  if (_gps.valid && !directions.isNav(env)) {
    var gp = toScreen(_gps.lat, _gps.lon, s.cx, s.cy, s.zoom, w, h);
    var gr = gpsReach(env, s);
    if (gp.x > -gr && gp.x < w + gr && gp.y > -gr && gp.y < h + gr) drawYouAreHere(ctx, env, s, gp.x, gp.y + top);
  }

  for (var i = 0; i < s.bookmarks.length; i++) {
    var bk = s.bookmarks[i];
    var bp = toScreen(bk.lat, bk.lon, s.cx, s.cy, s.zoom, w, h);
    if (bp.x > -20 && bp.x < w + 20 && bp.y > -20 && bp.y < h + 20) {
      ctx.setColor(THEME.ink);
      ctx.fillCircle(bp.x, bp.y + top, 6);
      ctx.setColor(THEME.bg);
      ctx.fillCircle(bp.x, bp.y + top, 3);
    }
  }

  // Curated food pins (labeled, on top of map data)
  if (!pinLayout.placed.length) return missing;
  ctx.save();
  if (pins) ctx.translate(pdx, pdy);
  for (var pm = 0; pm < pinLayout.placed.length; pm++) {
    drawPinMarker(ctx, pinLayout.placed[pm].x, pinLayout.placed[pm].y);
  }
  for (var pl = 0; pl < pinLayout.placed.length; pl++) {
    var pd = pinLayout.placed[pl];
    if (pd.label) paintPinLabel(ctx, pd.label);
    // Whole marker AND label are tappable -> open the venue detail page.
    var pinId = 'pin#' + pd.pin.name;
    zones.push([pd.x - 22 + pdx, pd.y - 34 + pdy, 44, 48, pinId]);
    if (pd.label) zones.push([pd.label.x - 2 + pdx, pd.label.y - 2 + pdy, pd.label.w + 4, pd.label.h + 4, pinId]);
  }
  ctx.restore();
  return missing;
}

// Centre crosshair, status, scale bar, credit and the floating keys.
// Coordinates show in the place card (a tapped pin or a long press). The
// bottom keys give way to a card (it owns the bottom); directions draw
// their own chrome.
function drawMapOverlays(ctx, env, s, L, missingTiles, tileStatus) {
  var W = env.w;
  if (directions.overlays(ctx, env, s, L)) return;
  if (_card) { drawMapTopControls(ctx, env, s, L); drawPlaceCard(ctx, env, _card, L); return; }
  if (_riskCard) { drawMapTopControls(ctx, env, s, L); drawRiskCard(ctx, env, _riskCard, L); return; }
  drawMapTopControls(ctx, env, s, L);
  // The crosshair marks what the pan keys move; a touch map has none.
  if (!L.touch) drawCrosshair(ctx, env, Math.floor(W / 2), L.viewTop + Math.floor(L.viewH / 2));

  var status = null;
  if (_locMsg && Date.now() < _locMsgUntil) status = _locMsg;
  else if (missingTiles && tileStatus.error) status = tileStatus.error;
  else if (missingTiles) status = 'Loading...';
  L.credit = tileStatus.attribution || '';
  drawMapBottomControls(ctx, env, s, L, status);
}

// What a place's Details shows: what handed the pin over (an event's
// details), else the venue-detail modal.
function openPlaceDetails(env, p) {
  var op = p.open;
  if (op && op.spec) {
    if (op.key) env.cacheShared(op.key, op.payload);
    env.navigate(op.spec);
  } else openVenueModal(env, p);
}

// The place card over the bottom of the map: name, what it is, how far,
// then Details and Directions.
// ---- risk layer (lib/_risk.js, docs/safe-routing.md) --------------------
// Hatched = avoid (score 8-9 or your avoid mark), dotted = caution (5-7),
// for the directions mode (walk by default) and the time of day. Patterns,
// not gray: gray dithers into mud on e-ink. From zoom 13 in.

var RISK_MIN_ZOOM = 13;

function riskMode(env) {
  var d = env.state.dir;
  return d && d.mode ? d.mode : 'walk';
}

function riskShown(env, s) {
  return s.riskOn !== false && s.zoom >= RISK_MIN_ZOOM && risk.hasData(env);
}

function riskDeps(env) {
  var s = env.state;
  return riskShown(env, s) ? [risk.version(env), riskMode(env), risk.isNight()] : 0;
}

function riskUiDeps(env) {
  return [env.state.riskOn !== false, _riskCard ? _riskCard.key + risk.markOf(env, _riskCard.key) : 0];
}

// Screen point (widget coords) -> lat/lon, the inverse of toScreen.
function fromScreen(s, x, y, W, H, top) {
  var px = x - W / 2, py = y - top - H / 2;
  if (_viewRot) {
    var c = Math.cos(_viewRot), sn = Math.sin(_viewRot), x0 = px;
    px = x0 * c - py * sn; py = x0 * sn + py * c;
  }
  return { lat: y2lat(s.cy + py, s.zoom), lon: x2lon(s.cx + px, s.zoom) };
}

function riskCellAtScreen(env, s, x, y) {
  if (!riskShown(env, s) || y < _L.viewTop || y > _L.viewTop + _L.viewH) return null;
  var p = fromScreen(s, x, y, env.w, _L.viewH, _L.viewTop), c = risk.keyAt(env, p.lat, p.lon);
  var sc = risk.score(env, c.key, riskMode(env), risk.isNight());
  if (sc < risk.CAUTION && !risk.markOf(env, c.key)) return null;
  c.lat = p.lat; c.lon = p.lon;
  return c;
}

function drawRisk(ctx, env, s, w, h, top) {
  if (!riskShown(env, s)) return;
  var r = Math.sqrt(w * w + h * h) / 2 + 8;
  var b = { minLat: y2lat(s.cy + r, s.zoom), maxLat: y2lat(s.cy - r, s.zoom),
            minLon: x2lon(s.cx - r, s.zoom), maxLon: x2lon(s.cx + r, s.zoom) };
  var g = risk.grid(env), mode = riskMode(env), night = risk.isNight();
  var cells = risk.cellsIn(env, b, mode, night, risk.CAUTION);
  function P(la, lo) { var p = toScreen(la, lo, s.cx, s.cy, s.zoom, w, h); p.y += top; return p; }
  ctx.save();
  ctx.setColor(THEME.ink);
  for (var i = 0; i < cells.length; i++) {
    var c = cells[i], la0 = c.i * g.dLat, lo0 = c.j * g.dLon;
    var q = [P(la0, lo0), P(la0, lo0 + g.dLon), P(la0 + g.dLat, lo0 + g.dLon), P(la0 + g.dLat, lo0)];
    if (c.mark === 'ok') { outlineQuad(ctx, q); continue; }
    // Pattern spacing follows the cell's size on screen: at the zoom a route
    // overview fits (13-14) a cell is ~10-20px, and 14px hatching left one
    // stray line per cell, which read as no shading at all.
    var side = Math.max(Math.abs(q[1].x - q[0].x) + Math.abs(q[1].y - q[0].y),
                        Math.abs(q[3].x - q[0].x) + Math.abs(q[3].y - q[0].y));
    if (c.s >= risk.AVOID) {
      hatchQuad(ctx, q, Math.max(5, Math.min(14, Math.round(side / 3))));
      if (c.mark === 'avoid') outlineQuad(ctx, q);
    } else dotQuad(ctx, q, Math.max(6, Math.min(16, Math.round(side / 3))));
  }
  ctx.restore();
}

function outlineQuad(ctx, q) {
  ctx.setLineWidth(RULE);
  ctx.strokePolyline([q[0].x, q[0].y, q[1].x, q[1].y, q[2].x, q[2].y, q[3].x, q[3].y], true);
  ctx.setLineWidth(1);
}

// Is (x, y) inside the convex quad? Same side of all four edges.
function inQuad(q, x, y) {
  var sign = 0;
  for (var k = 0; k < 4; k++) {
    var a = q[k], b = q[(k + 1) % 4];
    var cr = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
    if (cr === 0) continue;
    var sg = cr > 0 ? 1 : -1;
    if (sign && sg !== sign) return false;
    sign = sg;
  }
  return true;
}

// 45° lines x - y = c on a screen-fixed lattice, clipped to the quad, so
// neighbouring cells join into one hatched area.
function hatchQuad(ctx, q, step) {
  var minC = Infinity, maxC = -Infinity;
  for (var k = 0; k < 4; k++) { var v = q[k].x - q[k].y; if (v < minC) minC = v; if (v > maxC) maxC = v; }
  ctx.setLineWidth(2);
  for (var c = Math.ceil(minC / step) * step; c <= maxC; c += step) {
    // Points (t + c, t); keep the t inside every edge's half-plane.
    var t0 = -1e9, t1 = 1e9, ok = true;
    for (var e = 0; e < 4 && ok; e++) {
      var a = q[e], b = q[(e + 1) % 4], m = q[(e + 2) % 4];
      var nx = -(b.y - a.y), ny = b.x - a.x;
      if ((m.x - a.x) * nx + (m.y - a.y) * ny < 0) { nx = -nx; ny = -ny; }
      var k0 = (c - a.x) * nx - a.y * ny, k1 = nx + ny;   // (p - a)·n = k0 + t*k1
      if (k1 === 0) { if (k0 < 0) ok = false; continue; }
      var tt = -k0 / k1;
      if (k1 > 0) { if (tt > t0) t0 = tt; } else if (tt < t1) t1 = tt;
    }
    if (ok && t1 > t0) ctx.drawLine(t0 + c, t0, t1 + c, t1);
  }
  ctx.setLineWidth(1);
}

function dotQuad(ctx, q, step) {
  var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (var k = 0; k < 4; k++) {
    x0 = Math.min(x0, q[k].x); x1 = Math.max(x1, q[k].x); y0 = Math.min(y0, q[k].y); y1 = Math.max(y1, q[k].y);
  }
  for (var y = Math.ceil(y0 / step) * step; y <= y1; y += step) {
    var off = Math.round(y / step) % 2 ? step / 2 : 0;
    for (var x = Math.ceil((x0 - off) / step) * step + off; x <= x1; x += step) {
      if (inQuad(q, x, y)) ctx.fillRect(x - 1, y - 1, 3, 3);
    }
  }
}

// A tapped cell: its score, why, and the user's marks.
function drawRiskCard(ctx, env, rc, L) {
  var W = env.w, H = env.h, K = L.btnSz, I = L.inset, x = PAD, w = W - PAD * 2;
  var mode = riskMode(env), night = risk.isNight();
  var sc = risk.score(env, rc.key, mode, night), mk = risk.markOf(env, rc.key);
  var top = L.controlY - GAP - 116;
  ctx.setColor(THEME.bg); ctx.fillRect(0, top, W, H - top);
  ctx.setColor(THEME.ink); ctx.fillRect(0, top, W, RULE);
  var title = mk === 'ok' ? 'Marked ok' : sc >= risk.AVOID ? 'Avoid' : 'Caution';
  ctx.setFont(24, 'bold');
  ctx.fillText(title + ' · ' + sc + '/9 ' + (mode === 'car' ? 'driving' : 'walking') + (night ? ', night' : ', day'), x, top + 14, w);
  ctx.setFont(FONT.body);
  var lines = wrapText(ctx, risk.why(env, rc.key, mode) || 'No incidents of this kind here', w);
  for (var i = 0; i < lines.length && i < 2; i++) ctx.fillText(lines[i], x, top + 52 + i * (FONT.body + 6), w);
  var bw = Math.floor((W - 2 * I - 2 * GAP) / 3), by = L.controlY;
  drawMapFloatingButton(ctx, env, 'Avoid', I, by, bw, K, 'risk_mark_avoid');
  drawMapFloatingButton(ctx, env, 'OK here', I + bw + GAP, by, bw, K, 'risk_mark_ok');
  drawMapFloatingButton(ctx, env, mk ? 'Clear' : 'Close', I + 2 * (bw + GAP), by, W - 2 * I - 2 * (bw + GAP), K,
                        mk ? 'risk_mark_clear' : 'risk_mark_close');
}

// The place card over the keys: name, distance and kind, coordinates, then
// Details and Directions as Round 4 keys (square, 2 dp edge). Text and
// spacing in dp and the FONT scale, like the rest of the chrome: literal px
// came out half size on a 420 dpi phone.
function drawPlaceCard(ctx, env, p, L) {
  var W = env.w, H = env.h, K = L.btnSz, I = L.inset, x = I, w = W - I * 2;
  var tS = Math.round(FONT.body * 4 / 3), sp = uiPx(env, 12), edge = uiLine(env, 2);
  var coords = p.lat.toFixed(5) + ', ' + p.lon.toFixed(5);
  var line = p.label || '';
  if (_gps.valid) {
    var dm = metresBetween(_gps.lat, _gps.lon, p.lat, p.lon);
    line = route.fmtDist(dm) + (line ? ' · ' + line : '');
  }
  var textH = mapLineH(tS) + (line ? uiPx(env, 4) + mapLineH(FONT.body) : 0) + uiPx(env, 4) + mapLineH(FONT.small);
  var top = L.controlY - sp - textH - uiPx(env, 16);
  ctx.setColor(THEME.bg); ctx.fillRect(0, top, W, H - top);
  ctx.setColor(THEME.ink); ctx.fillRect(0, top, W, edge);
  var y = top + uiPx(env, 16);
  ctx.setFont(tS, 'bold'); ctx.fillText(p.name || 'Place', x, y, w);
  y += mapLineH(tS) + uiPx(env, 4);
  if (line) { ctx.setFont(FONT.body); ctx.fillText(line, x, y, w); y += mapLineH(FONT.body) + uiPx(env, 4); }
  ctx.setFont(FONT.small); ctx.fillText(coords, x, y, w);
  var bw = Math.floor((W - 2 * I - GAP) / 2), bx = I + bw + GAP, bw2 = W - 2 * I - bw - GAP;
  placeKey(ctx, env, 'Details', I, L.controlY, bw, K, 'card_info', false, edge);
  placeKey(ctx, env, 'Directions', bx, L.controlY, bw2, K, 'card_dir', true, edge);
}

// A card key: square, a 2 dp ink edge on the paper plate (filled: ink, the
// card's main action), inverted while pressed.
function placeKey(ctx, env, label, x, y, w, h, id, filled, edge) {
  var on = mapPressed(env, x, y, w, h, id), dark = filled ? !on : on;
  ctx.setColor(THEME.ink); ctx.fillRect(x, y, w, h);
  if (!dark) { ctx.setColor(THEME.bg); ctx.fillRect(x + edge, y + edge, w - 2 * edge, h - 2 * edge); }
  ctx.setColor(dark ? THEME.bg : THEME.ink);
  ctx.setFont(FONT.body, 'bold');
  var tw = ctx.measureText(label).width;
  ctx.fillText(label, Math.round(x + (w - tw) / 2), Math.round(y + (h - FONT.body) / 2), w - 2 * edge);
  ctx.setColor(THEME.ink);
  env.hitZone(x, y, w, h, id);
}

function metresBetween(a1, o1, a2, o2) {
  var k = Math.PI / 180, x = (o2 - o1) * k * Math.cos((a1 + a2) / 2 * k), y = (a2 - a1) * k;
  return Math.sqrt(x * x + y * y) * 6371008;
}

function rectsOverlap(a, b) {
  return !(a.x + a.w <= b.x || b.x + b.w <= a.x ||
           a.y + a.h <= b.y || b.y + b.h <= a.y);
}

function rectFits(rect, W, bottom) {
  var L = _lab || { top: 0, left: 0, right: W };
  return rect.x >= L.left + 2 && rect.x + rect.w <= L.right - 2 && rect.y >= L.top + 50 && rect.y + rect.h <= bottom;
}

function rectIsFree(rect, boxes) {
  for (var i = 0; i < boxes.length; i++) {
    if (rectsOverlap(rect, boxes[i])) return false;
  }
  return true;
}

function pickLabelRect(x, cy, r, tm, W, boxes, bottom) {
  var w = tm.width + 8;
  var h = (tm.height || FONT.small) + 8;
  var candidates = [
    { x: x + r + 4, y: cy - Math.floor(FONT.small / 2) - 2, w: w, h: h },
    { x: x - r - 4 - w, y: cy - Math.floor(FONT.small / 2) - 2, w: w, h: h },
    { x: x - Math.floor(w / 2), y: cy - r - h - 2, w: w, h: h },
    { x: x - Math.floor(w / 2), y: cy + 14, w: w, h: h },
    { x: x + r + 2, y: cy - r - h, w: w, h: h },
    { x: x - r - 2 - w, y: cy - r - h, w: w, h: h },
    { x: x + r + 2, y: cy + 10, w: w, h: h },
    { x: x - r - 2 - w, y: cy + 10, w: w, h: h }
  ];
  // A pin near the screen edge: the same above/below spots slid sideways onto
  // the screen (and one row further down), so its label still finds a place.
  var lx = _lab ? _lab.left : 0, rx = _lab ? _lab.right : W;
  var cx = Math.max(lx + 4, Math.min(rx - w - 4, x - Math.floor(w / 2)));
  candidates.push({ x: cx, y: cy + 14, w: w, h: h }, { x: cx, y: cy - r - h - 2, w: w, h: h },
                  { x: cx, y: cy + 14 + h + 4, w: w, h: h });
  for (var i = 0; i < candidates.length; i++) {
    if (rectFits(candidates[i], W, bottom) && rectIsFree(candidates[i], boxes)) return candidates[i];
  }
  return null;
}

// Teardrop pin marker. Tip sits exactly on (x, y).
function drawPinMarker(ctx, x, y) {
  var r = 7, cy = y - 12;
  ctx.setColor(THEME.ink);
  ctx.fillCircle(x, cy, r);
  ctx.fillPolygon([x - 5, cy + 3, x + 5, cy + 3, x, y]);
  ctx.setColor(THEME.bg);
  ctx.fillCircle(x, cy, 3);
}

// Screen positions of the on-screen pins, marker boxes reserved first so no
// label lands on a neighbouring pin, then labels (starred pins first).
function layoutPins(ctx, s, w, h, top, labelBottom) {
  var out = { placed: [], boxes: [] };
  var all = allPins();
  if (!all.length) return out;
  var ordered = all.slice().sort(function(a, b) {
    return (b.star ? 1 : 0) - (a.star ? 1 : 0);
  });
  for (var i = 0; i < ordered.length; i++) {
    var pp = toScreen(ordered[i].lat, ordered[i].lon, s.cx, s.cy, s.zoom, w, h);
    if (pp.x < -30 || pp.x > w + 30 || pp.y < -20 || pp.y > h + 20) continue;
    var py = pp.y + top;
    out.boxes.push({ x: pp.x - 8, y: py - 20, w: 16, h: 22 });
    out.placed.push({ pin: ordered[i], x: pp.x, y: py, label: null });
  }
  for (var j = 0; j < out.placed.length; j++) {
    var pd = out.placed[j];
    pd.label = layoutPinLabel(ctx, pd.x, pd.y, pd.pin, w, out.boxes, labelBottom);
  }
  return out;
}

// Label box for the pin whose tip is (x, y), pushed onto labelBoxes, or null.
// Name and detail word-wrap instead of truncating (a schedule pin's detail is
// one "8–11p Act" line per set). A crowded pin tries less text before giving
// up: everything, then the name + first set, then the name alone.
function layoutPinLabel(ctx, x, y, pin, W, labelBoxes, labelBottom) {
  var r = 7, cy = y - 12;
  var maxLabelW = Math.min(240, Math.max(96, W - 24));
  ctx.setFont(FONT.small, pin.star ? 'bold' : undefined);
  var nameLines = wrapText(ctx, pin.name || '', maxLabelW).slice(0, 2);
  ctx.setFont(FONT.small);
  var detailAll = pin.label ? wrapText(ctx, String(pin.label), maxLabelW) : [];
  var firstSet = pin.label ? wrapText(ctx, String(pin.label).split('\n')[0], maxLabelW) : [];
  var lineH = mapLineH(FONT.small);
  var tries = [detailAll.slice(0, 8), firstSet.slice(0, 2), []];
  for (var t = 0; t < tries.length; t++) {
    if (t > 0 && tries[t].length >= tries[t - 1].length && tries[t].length) continue;
    var det = tries[t], width = 0;
    ctx.setFont(FONT.small, pin.star ? 'bold' : undefined);
    for (var i = 0; i < nameLines.length; i++) width = Math.max(width, ctx.measureText(nameLines[i]).width);
    ctx.setFont(FONT.small);
    for (var j = 0; j < det.length; j++) width = Math.max(width, ctx.measureText(det[j]).width);
    var tm = { width: width, height: lineH * (nameLines.length + det.length) };
    var rect = pickLabelRect(x, cy, r, tm, W, labelBoxes, labelBottom || 720);
    if (!rect) continue;
    labelBoxes.push(rect);
    return { x: rect.x, y: rect.y, w: rect.w, h: rect.h, nameLines: nameLines, detailLines: det, star: !!pin.star };
  }
  return null;
}

function paintPinLabel(ctx, L) {
  var lineH = mapLineH(FONT.small), ty = L.y + 2;
  ctx.setColor(THEME.bg);
  ctx.fillRect(L.x, L.y, L.w, L.h);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.small, L.star ? 'bold' : undefined);
  for (var i = 0; i < L.nameLines.length; i++) { ctx.fillText(L.nameLines[i], L.x + 3, ty); ty += lineH; }
  ctx.setFont(FONT.small);
  for (var j = 0; j < L.detailLines.length; j++) { ctx.fillText(L.detailLines[j], L.x + 3, ty); ty += lineH; }
}

// Open the venue-detail modal for a tapped pin: stash the pin in cacheShared
// and navigate to app.modal_host, which draws Back+title chrome and renders
// app.venue_detail embedded (same modal plumbing as the schedule/terminal).
function openVenueModal(env, pin) {
  if (!env.cacheShared || !env.navigate) return;
  var params = {
    name: String(pin.name || ''),
    label: String(pin.label || ''),
    lat: String(pin.lat),
    lon: String(pin.lon),
    src: String(pin.src || ''),
    url: String(pin.url || ''),
    website: String(pin.website || '')
  };
  if (typeof pin.dist_km === 'number') params.dist_km = String(pin.dist_km);
  env.cacheShared('_venueModal', { spec: 'app.venue_detail@full', params: params });
  env.navigate('app.modal_host@full()', { k: '_venueModal' });
}

directions.bind({
  gps: function () { return _gps; },
  requestLocation: requestLocation,
  gpsErr: function () { return _gpsErr; },
  watchGps: watchGps,
  layout: function () { return _L; },
  lon2x: function (lon, z) { return lon2x(lon, z); },
  lat2y: function (lat, z) { return lat2y(lat, z); },
  sync: syncLatLon,
  toScreen: function (lat, lon, s, w, h) { return toScreen(lat, lon, s.cx, s.cy, s.zoom, w, h); },
  fitBox: fitBox,
  pinGlyph: drawPinMarker,
  floatIcon: function (ctx, env, icon, x, y, w, h, id, opts) {
    mapFloatingPlate(ctx, env, x, y, w, h);
    drawIconButton(ctx, env, icon, x, y, w, h, id, opts);
  },
  floatBtn: function (ctx, env, label, x, y, w, h, id, opts) {
    mapFloatingPlate(ctx, env, x, y, w, h);
    drawButton(ctx, env, label, x, y, w, h, id, { size: FONT.body, filled: !!(opts && opts.filled) });
  }
});
