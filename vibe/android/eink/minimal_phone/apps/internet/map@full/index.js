// Map — OpenStreetMap vector map viewer
// Vector tiles (OpenMapTiles schema, OpenFreeMap by default) via
// lib/_maptiles.js, drawn for e-ink by lib/_maprender.js; Nominatim for
// search (app.mapsearch).

var maptiles = require('./_maptiles.js');
var maprender = require('./_maprender.js');

var TILE_SIZE = 256;   // world px per tile at s.zoom; vector tiles draw at 2x this
var MIN_ZOOM = 12;
var MAX_ZOOM = 19;       // tiles stop at z14 and overzoom from there; z19 is ~70m across
var FIT_MAX_ZOOM = 18;   // fitting pins never opens closer than this
var PAN_PX = 80;
var _lastZoomFactor = 0;   // cached Math.pow(2, zoom) * TILE_SIZE
var _lastZoom = -1;

// Device fix via the shared provider (native env.location or Android env.jni).
var _gps = { valid: false, lat: 0, lon: 0 };
var _gpsFetching = false;

// Curated pins overlaid on the map. File resolution (see
// docs/data-organization.md):
//   param `path` -> explicit, e.g. summary/2026-06-30/brighton-beach/map.json
//   param `pins` -> legacy bare filename
//   no param     -> summary/<today>/<sole place-combo>/map.json
//   fallback     -> flat map-pins.json, then latefood.json
// Shape: { items: [{name, lat, lon, star, src, verified}] }.
var _pins = null;

// Local date key (YYYY-MM-DD) from the device clock; keys the day's query folder.
function pinsDateKey(env) {
  var t = env.system && env.system.time;
  var d = (t instanceof Date) ? t : (typeof t === 'number' ? new Date(t) : new Date());
  var m = ('0' + (d.getMonth() + 1)).slice(-2);
  var day = ('0' + d.getDate()).slice(-2);
  return d.getFullYear() + '-' + m + '-' + day;
}

// The single sub-directory of `dir`, or null if zero/many (ambiguous).
function pinsSoleSubdir(env, dir) {
  var list = env.fs && env.fs.readDirStat && env.fs.readDirStat(dir);
  if (!list || !list.length) return null;
  var found = null;
  for (var i = 0; i < list.length; i++) {
    if (list[i].isDir) {
      if (found) return null;
      found = list[i].name;
    }
  }
  return found;
}

// Resolve the pins file, or null to let loadPins fall back to legacy flat files.
function pinsFile(env) {
  var p = env.params || {};
  if (p.path) return p.path;
  if (p.pins) return p.pins;
  var dir = 'summary/' + pinsDateKey(env);
  var combo = pinsSoleSubdir(env, dir);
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
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
}

function drawMapFloatingButton(ctx, env, label, x, y, w, h, id) {
  mapFloatingPlate(ctx, env, x, y, w, h);
  drawButton(ctx, env, label, x, y, w, h, id, { size: FONT.body });
}

function drawMapFloatingIconButton(ctx, env, icon, x, y, w, h, id) {
  mapFloatingPlate(ctx, env, x, y, w, h);
  drawIconButton(ctx, env, icon, x, y, w, h, id);
}

function loadPins(env) {
  _pins = [];
  try {
    var file = pinsFile(env);
    var raw = file && env.fs && env.fs.read(file);
    // Legacy fallback when no query folder resolved (or it was empty).
    if (!raw) raw = env.fs && env.fs.read('map-pins.json');
    if (!raw) raw = env.fs && env.fs.read('latefood.json');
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

var _gpsFreshAsked = false;
var _gpsLiveRevision = 0;

function requestLocation(env) {
  if (_gpsFetching) return;
  var prov;
  try { prov = require('location'); } catch (e) { return; }
  if (!prov || !prov.get) return;
  _gpsFetching = true;
  var revision = _gpsLiveRevision;
  Promise.resolve().then(function() { return prov.get(env); }).then(function(r) {
    _gpsFetching = false;
    if (revision === _gpsLiveRevision && r && typeof r.lat === 'number' && typeof r.lng === 'number') {
      _gps = { valid: true, lat: r.lat, lon: r.lng };
    }
  }, function() { _gpsFetching = false; });

  // Polling get() only ever replays the OS cache; fire a one-shot live request so
  // the cache actually refreshes (and upgrade to it when it lands).
  if (!_gpsFreshAsked && prov.getFresh) {
    _gpsFreshAsked = true;
    Promise.resolve().then(function() { return prov.getFresh(env); }).then(function(r) {
      _gpsFreshAsked = false;
      if (r && typeof r.lat === 'number' && typeof r.lng === 'number') {
        _gpsLiveRevision++;
        _gps = { valid: true, lat: r.lat, lon: r.lng };
      }
    }, function() { _gpsFreshAsked = false; });
  }
}

// Keep showing the cached position while Locate waits for its fresh fix.
// Clear the request on failure too, so an unrelated future fix cannot move it.
function finishLocate(s) {
  if (!s._locateRequested || _gpsFetching || _gpsFreshAsked) return false;
  s._locateRequested = false;
  if (!_gps.valid) return false;
  centerOnLocation(s, _gps);
  return true;
}

function updateZoomCache(zoom) {
  if (zoom !== _lastZoom) {
    _lastZoom = zoom;
    _lastZoomFactor = Math.pow(2, zoom) * TILE_SIZE;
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
function toScreen(lat, lon, cx, cy, zoom, W, H) {
  var px = lon2x(lon, zoom) - cx + W / 2;
  var py = lat2y(lat, zoom) - cy + H / 2;
  return { x: px, y: py };
}

// Vector tiles covering the view, drawn by lib/_maprender.js. Tile servers
// cut 512px tiles, so the data zoom is one below the 256px view zoom (and
// overzoomed past the source's maxzoom). Returns how many tiles are not on
// screen yet (fetching, or waiting for next frame's decode).
function drawTiles(ctx, env, s, W, mapH, mapTop, labelBottom, boxes) {
  var st = maptiles.status(env);
  var dz = Math.max(st.minzoom, Math.min(st.maxzoom, s.zoom - 1));
  var size = TILE_SIZE * Math.pow(2, s.zoom - dz);
  var x0 = s.cx - W / 2, y0 = s.cy - mapH / 2;
  // Decoding is the slow part on device (~0.5s for a downtown tile); a 600x800
  // view needs at most 4, a bigger canvas finishes on the next frame.
  var budget = { decodes: 4 };
  var list = [], missing = 0;
  var tx0 = Math.floor(x0 / size), tx1 = Math.floor((x0 + W - 1) / size);
  var ty0 = Math.floor(y0 / size), ty1 = Math.floor((y0 + mapH - 1) / size);
  maptiles.reserve((tx1 - tx0 + 1) * (ty1 - ty0 + 1));
  for (var ty = ty0; ty <= ty1; ty++) {
    for (var tx = tx0; tx <= tx1; tx++) {
      var t = maptiles.get(env, dz, tx, ty, budget, s.zoom >= 16);
      if (t) list.push({ tile: t, ox: Math.round(tx * size - x0), oy: Math.round(ty * size - y0) + mapTop, size: size });
      else missing++;
    }
  }
  if (list.length) maprender.draw(ctx, env, list, { zoom: s.zoom, top: mapTop, bottom: labelBottom, boxes: boxes });
  if (budget.deferred) env.timeout(50);
  return missing;
}

function getMapH(env) {
  // The full-bleed map area. Controls float on top of the map instead of
  // consuming map height.
  return Math.max(200, env.h - 48);
}

function centerOnLocation(s, loc) {
  s.lat = loc.lat;
  s.lon = loc.lon;
  s.cx = lon2x(s.lon, s.zoom);
  s.cy = lat2y(s.lat, s.zoom);
}

// Frame every overlay pin: center on their midpoint and pick the closest zoom
// at which the whole cluster fits inside the map viewport (with a px margin).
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
  var cLat = (minLat + maxLat) / 2, cLon = (minLon + maxLon) / 2;
  var W = env.w, H = getMapH(env), pad = 48;
  var z = FIT_MAX_ZOOM;
  for (; z > MIN_ZOOM; z--) {
    var spanX = lon2x(maxLon, z) - lon2x(minLon, z);
    var spanY = lat2y(minLat, z) - lat2y(maxLat, z); // lat2y inverts: south=larger y
    if (spanX <= W - 2 * pad && spanY <= H - 2 * pad) break;
  }
  s.zoom = z;
  s.lat = cLat; s.lon = cLon;
  s.cx = lon2x(cLon, z);
  s.cy = lat2y(cLat, z);
  return true;
}

function fitPins(env) {
  return fitPinsView(env);
}

function handleMapInput(env) {
  var s = env.state, inp = env.input || {};
  // A tap on any pin marker or its label (registered as 'pin#<name>') opens a
  // real venue-detail modal on the nav stack (app.venue_detail via modal_host),
  // matching how the schedule/terminal show modals.
  if (inp.hit && inp.hit.indexOf('pin#') === 0 && _pins) {
    var tapName = inp.hit.slice(4);
    for (var tp = 0; tp < _pins.length; tp++) {
      if (_pins[tp].name === tapName) { openVenueModal(env, _pins[tp]); return true; }
    }
  }

  // Handle input
  var moved = false;
  if (inp.key === 'w' || inp.key === 'W') { s.cy -= PAN_PX; moved = true; }
  if (inp.key === 's' || inp.key === 'S') { s.cy += PAN_PX; moved = true; }
  if (inp.key === 'a' || inp.key === 'A') { s.cx -= PAN_PX; moved = true; }
  if (inp.key === 'd' || inp.key === 'D') { s.cx += PAN_PX; moved = true; }

  // Zoom
  if (inp.key === 'e' || inp.key === '=' || inp.key === '+' || inp.hit === 'zoom_in') {
    if (s.zoom < MAX_ZOOM) {
      var cLon = x2lon(s.cx, s.zoom);
      var cLat = y2lat(s.cy, s.zoom);
      s.zoom++;
      s.cx = lon2x(cLon, s.zoom);
      s.cy = lat2y(cLat, s.zoom);
      moved = true;
    }
  }
  if (inp.key === 'q' || inp.key === '-' || inp.hit === 'zoom_out') {
    if (s.zoom > MIN_ZOOM) {
      var cLon = x2lon(s.cx, s.zoom);
      var cLat = y2lat(s.cy, s.zoom);
      s.zoom--;
      s.cx = lon2x(cLon, s.zoom);
      s.cy = lat2y(cLat, s.zoom);
      moved = true;
    }
  }

  // Search: push the search screen as a separate nav-stack widget; it returns
  // a {lat, lon} we recenter on (consumed via takeResult above). F = find; '/'
  // is unreachable on the QWERTY keyboard.
  if (inp.key === 'f' || inp.key === 'F' || inp.key === '/' || inp.hit === 'search_btn') {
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

  // Swipe to pan
  if (inp.swipe && inp.swipe.active) {
    if (inp.swipe.dir === 'up') { s.cy += PAN_PX * 2; moved = true; }
    if (inp.swipe.dir === 'down') { s.cy -= PAN_PX * 2; moved = true; }
    if (inp.swipe.dir === 'left') { s.cx += PAN_PX * 2; moved = true; }
    if (inp.swipe.dir === 'right') { s.cx -= PAN_PX * 2; moved = true; }
  }

  // Handle locate me (request GPS, center when the fix arrives)
  if (inp.hit === 'locate_btn' || inp.key === 'l') {
    requestLocation(env);
    s._locateRequested = true;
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

    // Init center from lat/lon
    s.cx = lon2x(s.lon, s.zoom);
    s.cy = lat2y(s.lat, s.zoom);

    // Request fresh GPS fix (async; centers on arrival in render)
    requestLocation(env);

    loadPins(env);
    // With a curated overlay present, frame all its pins instead of the GPS
    // dot — the user opened the map to see the places. Lock out the late-GPS
    // auto-recenter so the fix arriving a beat later can't yank the view away
    // (LOC button still recenters on demand).
    if (_pins && _pins.length) {
      s._gpsLocked = true;
      fitPinsView(env);
    }
    // Tiles load from render (disk cache first); the timer retries failed
    // ones and moves the location dot.
    env.timer(5000);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      if (backPressed(env)) return true;
      return handleMapInput(env);
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h, s = env.state;

    // Returning from that modal via "Show on map": recenter on the chosen venue.
    if (env.cacheShared) {
      var vgoto = env.cacheShared('_venueGoto');
      if (vgoto && typeof vgoto.lat === 'number') {
        s.lat = vgoto.lat; s.lon = vgoto.lon;
        s.cx = lon2x(s.lon, s.zoom); s.cy = lat2y(s.lat, s.zoom);
        env.cacheShared('_venueGoto', null);
      }
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // A search screen (app.mapsearch) we pushed may have returned a place to
    // recenter on. Search/results are now their own nav-stack widgets, not an
    // in-widget mode, so there's no modal-Back handshake to maintain here.
    var goto_ = takeResult(env, 'mapGoto');
    if (goto_ && typeof goto_.lat === 'number' && typeof goto_.lon === 'number') {
      s.lat = goto_.lat; s.lon = goto_.lon;
      s.cx = lon2x(s.lon, s.zoom);
      s.cy = lat2y(s.lat, s.zoom);
    }

    // Auto-center on first GPS fix (handles the init() race)
    if (!s._gpsLocked && _gps.valid) {
      centerOnLocation(s, _gps);
      s._gpsLocked = true;
    }

    // Handle deferred locate-me (fix arrives a frame or two after request)
    finishLocate(s);

    // === TOP BAR (standard header) ===
    ctx.setColor('#000000');
    var hdrY = drawHeader(ctx, env, 'Map');
    // Zoom level + GPS indicator (right side of header)
    ctx.setFont(FONT.small);
    var hasGps = _gps.valid;
    var zoomText = 'Zoom ' + s.zoom;
    var zm = ctx.measureText(zoomText);
    // Sit on the header's own row. PAD+2 assumed the header started at the top
    // of the panel; on a phone with a status-bar/cutout inset drawHeader is
    // pushed down and this label floated above it, outside the app's chrome.
    var zoomY = uiHeaderTopInset(env) + PAD - 4 + Math.floor((FONT.back + 14 - zm.height) / 2);
    rightText(ctx, zoomText, zoomY, W);
    if (hasGps) {
      ctx.fillCircle(W - PAD - zm.width - 12, zoomY + Math.floor(zm.height / 2), 4);
    }

    var mapTop = hdrY;
    var mapH = Math.max(120, H - hdrY);
    var btnSz = mapButtonSize(env);
    // Wide enough for the label: "Locate" at body size outgrows 1.35 keys on
    // a 420dpi panel.
    ctx.setFont(FONT.body);
    var locateW = Math.max(Math.ceil(btnSz * 1.35), Math.ceil(ctx.measureText('Locate').width) + GAP * 3);
    var inset = uiFooterHorizontalInset(env);
    var bottomPad = uiFooterBottomPad(env);
    var controlGap = GAP;
    var controlY = Math.max(mapTop + GAP, H - bottomPad - btnSz);
    var leftControlX = inset;
    var rightControlX = W - inset - locateW - btnSz - controlGap;
    var labelBottom = Math.max(mapTop + FONT.small + GAP, controlY - mapLineH(FONT.small) * 2 - GAP * 2);

    // === MAP AREA ===
    ctx.clip(0, mapTop, W, mapH);

    // Map labels keep clear of the curated pins drawn over them below.
    var pinBoxes = [];
    for (var pb = 0; _pins && pb < _pins.length; pb++) {
      var pq = toScreen(_pins[pb].lat, _pins[pb].lon, s.cx, s.cy, s.zoom, W, mapH);
      pinBoxes.push({ x: pq.x - 12, y: pq.y + mapTop - 24, w: 24, h: 28 });
    }
    var missingTiles = drawTiles(ctx, env, s, W, mapH, mapTop, labelBottom, pinBoxes);
    var tileStatus = maptiles.status(env);

    // Draw GPS position marker
    if (_gps.valid) {
      var gp = toScreen(_gps.lat, _gps.lon, s.cx, s.cy, s.zoom, W, mapH);
      if (gp.x > -20 && gp.x < W + 20 && gp.y > -20 && gp.y < mapH + 20) {
        var gpY = gp.y + mapTop;
        // Outer ring
        ctx.setColor('#000000');
        ctx.fillCircle(gp.x, gpY, 8);
        // Inner dot
        ctx.setColor('#FFFFFF');
        ctx.fillCircle(gp.x, gpY, 5);
        ctx.setColor('#000000');
        ctx.fillCircle(gp.x, gpY, 3);
      }
    }

    // Draw center crosshair
    ctx.setColor('#000000');
    var crossY = mapTop + Math.floor(mapH / 2);
    ctx.fillRect(W / 2 - 8, crossY - 1, 16, 2);
    ctx.fillRect(W / 2 - 1, crossY - 8, 2, 16);

    // Draw bookmarks
    for (var i = 0; i < s.bookmarks.length; i++) {
      var bk = s.bookmarks[i];
      var bp = toScreen(bk.lat, bk.lon, s.cx, s.cy, s.zoom, W, mapH);
      if (bp.x > -20 && bp.x < W + 20 && bp.y > -20 && bp.y < mapH + 20) {
        ctx.setColor('#000000');
        ctx.fillCircle(bp.x, bp.y + mapTop, 6);
        ctx.setColor('#FFFFFF');
        ctx.fillCircle(bp.x, bp.y + mapTop, 3);
      }
    }

    // Draw curated food pins (labeled, on top of map data)
    if (_pins && _pins.length) {
      var labelBoxes = [];
      var orderedPins = _pins.slice().sort(function(a, b) {
        return (b.star ? 1 : 0) - (a.star ? 1 : 0);
      });
      for (var pi = 0; pi < orderedPins.length; pi++) {
        var pin = orderedPins[pi];
        var pp = toScreen(pin.lat, pin.lon, s.cx, s.cy, s.zoom, W, mapH);
        if (pp.x < -30 || pp.x > W + 30 || pp.y < -20 || pp.y > mapH + 20) continue;
        var lblRect = drawFoodPin(ctx, pp.x, pp.y + mapTop, pin, W, labelBoxes, labelBottom);
        // Whole marker AND label are tappable -> open the venue detail page.
        var pinId = 'pin#' + pin.name;
        env.hitZone(pp.x - 22, pp.y + mapTop - 34, 44, 48, pinId);
        if (lblRect) env.hitZone(lblRect.x - 2, lblRect.y - 2, lblRect.w + 4, lblRect.h + 4, pinId);
      }
    }

    ctx.unclip();

    // Coordinates + loading overlay (above the floating controls)
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    // Its own line above the credit line, so status, coordinates and credit
    // never share a row.
    var lineH = mapLineH(FONT.small);
    var overlayY = Math.max(mapTop + GAP, controlY - lineH * 2 - GAP - Math.floor(GAP / 2));
    var cLat = y2lat(s.cy, s.zoom).toFixed(4);
    var cLon = x2lon(s.cx, s.zoom).toFixed(4);
    var coords = cLat + ', ' + cLon;
    var status = null;
    if (missingTiles && tileStatus.error) status = tileStatus.error;
    else if (missingTiles) status = 'Loading...';
    var coordsW = ctx.measureText(coords).width;
    if (status) status = truncateText(ctx, status, W - PAD * 2 - coordsW - GAP * 2);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(W - PAD - coordsW - 2, overlayY - 2, coordsW + 4, lineH + 4);
    if (status) ctx.fillRect(PAD - 2, overlayY - 2, ctx.measureText(status).width + 4, lineH + 4);
    ctx.setColor('#000000');
    rightText(ctx, coords, overlayY, W);
    if (status) ctx.fillText(status, PAD, overlayY);

    // === FLOATING CONTROLS ===
    ctx.setFont(FONT.small);
    var credit = tileStatus.attribution;
    var creditWidth = ctx.measureText(credit).width;
    var creditY = controlY - mapLineH(FONT.small) - GAP;
    ctx.setColor('#FFFFFF');
    ctx.fillRect(inset - 2, creditY - 2, creditWidth + 4, mapLineH(FONT.small) + 4);
    ctx.setColor('#000000');
    ctx.fillText(credit, inset, creditY);
    ctx.setFont(FONT.body);

    // Zoom out
    drawMapFloatingIconButton(ctx, env, 'minus', leftControlX, controlY, btnSz, btnSz, 'zoom_out');

    // Zoom in
    drawMapFloatingIconButton(ctx, env, 'plus', leftControlX + btnSz + controlGap, controlY, btnSz, btnSz, 'zoom_in');

    // Fit-to-pins (only meaningful with a curated overlay)
    if (_pins && _pins.length) {
      drawMapFloatingButton(ctx, env, 'Fit', leftControlX + 2 * (btnSz + controlGap), controlY, locateW, btnSz, 'fit_btn');
    }

    // Locate me
    drawMapFloatingButton(ctx, env, 'Locate', rightControlX, controlY, locateW, btnSz, 'locate_btn');

    // Search
    drawMapFloatingIconButton(ctx, env, 'search', rightControlX + locateW + controlGap, controlY, btnSz, btnSz, 'search_btn');
  },

  destroy(env) {
    env.cancelTimers();
    maptiles.release();
    _pins = null;
  }
};

function rectsOverlap(a, b) {
  return !(a.x + a.w <= b.x || b.x + b.w <= a.x ||
           a.y + a.h <= b.y || b.y + b.h <= a.y);
}

function rectFits(rect, W, bottom) {
  return rect.x >= 2 && rect.x + rect.w <= W - 2 && rect.y >= 50 && rect.y + rect.h <= bottom;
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
    { x: x - Math.floor(w / 2), y: cy + r + 2, w: w, h: h }
  ];
  for (var i = 0; i < candidates.length; i++) {
    if (rectFits(candidates[i], W, bottom) && rectIsFree(candidates[i], boxes)) return candidates[i];
  }
  return null;
}

// Teardrop pin with a white-haloed label. Tip sits exactly on (x, y).
// Starred pins get first claim on label space; nearby non-star labels can drop.
function drawFoodPin(ctx, x, y, pin, W, labelBoxes, labelBottom) {
  var r = 7, cy = y - 12;
  ctx.setColor('#000000');
  ctx.fillCircle(x, cy, r);
  ctx.fillPolygon([x - 5, cy + 3, x + 5, cy + 3, x, y]);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(x, cy, 3);

  ctx.setFont(FONT.small);
  var name = pin.name || '';
  var detail = pin.label || '';
  var maxLabelW = Math.min(210, Math.max(96, W - 24));
  if (pin.star) ctx.setFont(FONT.small, 'bold');
  var nameLine = truncateText(ctx, name, maxLabelW);
  var nameM = ctx.measureText(nameLine);
  ctx.setFont(FONT.small);
  var detailLine = detail ? truncateText(ctx, detail, maxLabelW) : '';
  var detailM = detailLine ? ctx.measureText(detailLine) : { width: 0 };
  var lineH = mapLineH(FONT.small);
  var tm = {
    width: Math.max(nameM.width, detailM.width),
    height: detailLine ? lineH * 2 : lineH
  };
  var rect = pickLabelRect(x, cy, r, tm, W, labelBoxes || [], labelBottom || 720);
  if (!rect && !pin.star) return null;
  if (!rect) {
    // A starred pin gets to fall back to a forced position -- but only if that
    // position is still free. Forcing it unconditionally is what turned a
    // cluster of starred venues into a stack of labels printed through each
    // other; unreadable is worse than absent, and the pin itself still marks
    // the spot (tapping it opens the venue).
    rect = {
      x: Math.max(2, Math.min(W - tm.width - 10, x + r + 4)),
      y: Math.min(labelBottom - tm.height - 8, cy - Math.floor(tm.height / 2) - 2),
      w: tm.width + 8,
      h: tm.height + 8
    };
    if (!rectIsFree(rect, labelBoxes || [])) return null;
  }
  if (labelBoxes) labelBoxes.push(rect);

  var lx = rect.x + 3;
  var ly = rect.y + 2;
  ctx.setColor('#FFFFFF');
  ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  ctx.setColor('#000000');
  ctx.setFont(FONT.small, pin.star ? 'bold' : undefined);
  ctx.fillText(nameLine, lx, ly);
  ctx.setFont(FONT.small);
  if (detailLine) ctx.fillText(detailLine, lx, ly + lineH);
  return rect; // label box, for a whole-label tap zone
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
    src: String(pin.src || '')
  };
  if (typeof pin.dist_km === 'number') params.dist_km = String(pin.dist_km);
  env.cacheShared('_venueModal', { spec: 'app.venue_detail@full', params: params });
  env.navigate('app.modal_host@full()', { k: '_venueModal' });
}
