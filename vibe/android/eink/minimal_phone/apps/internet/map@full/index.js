// Map — OpenStreetMap vector map viewer
// Overpass API for geometry, Nominatim for search

var TILE_SIZE = 256;
var MIN_ZOOM = 13;
var MAX_ZOOM = 18;
var PAN_PX = 80;
var BAR_H = 74; // bottom bar height: RULE + 72px touch-target buttons

// Transient data — kept out of env.state to avoid JSON serialization
var _mapData = null;       // raw Overpass elements
var _classified = null;    // {water, parks, buildings, roads, pois}
var _lastBBox = null;
var _fetching = false;
var _refetchPending = false;
var _fetchError = null;
var _searching = false;
var _searchResults = [];
var _searchError = null;
var _lastZoomFactor = 0;   // cached Math.pow(2, zoom) * TILE_SIZE
var _lastZoom = -1;

// GPS fix via the shared location provider (env.location/locationRequest are not
// implemented natively — the provider is the real path, reusing env.jni).
var _gps = { valid: false, lat: 0, lon: 0 };
var _gpsFetching = false;

// Curated pins overlaid on the map (data/latefood.json: items[] w/ lat/lon).
var _pins = null;

function loadPins(env) {
  _pins = [];
  try {
    var raw = env.fs && env.fs.read('latefood.json');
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

function requestLocation(env) {
  if (_gpsFetching) return;
  var prov;
  try { prov = require('location'); } catch (e) { return; }
  if (!prov || !prov.get) return;
  _gpsFetching = true;
  Promise.resolve(prov.get(env)).then(function(r) {
    _gpsFetching = false;
    if (r && typeof r.lat === 'number' && typeof r.lng === 'number') {
      _gps = { valid: true, lat: r.lat, lon: r.lng };
    }
  }, function() { _gpsFetching = false; });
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

// Get bounding box in lat/lon from screen center
function getBBox(cx, cy, zoom, W, H) {
  var minLon = x2lon(cx - W / 2, zoom);
  var maxLon = x2lon(cx + W / 2, zoom);
  var maxLat = y2lat(cy - H / 2, zoom);
  var minLat = y2lat(cy + H / 2, zoom);
  return { s: minLat, w: minLon, n: maxLat, e: maxLon };
}

// Road width by type
function roadWidth(highway) {
  if (highway === 'motorway' || highway === 'trunk') return 5;
  if (highway === 'primary' || highway === 'secondary') return 4;
  if (highway === 'tertiary' || highway === 'residential') return 3;
  if (highway === 'service' || highway === 'unclassified') return 2;
  if (highway === 'footway' || highway === 'path' || highway === 'cycleway') return 1;
  return 2;
}

// POI symbol by amenity
function poiSymbol(tags) {
  if (tags.amenity === 'cafe' || tags.amenity === 'coffee') return 'C';
  if (tags.amenity === 'restaurant') return 'R';
  if (tags.amenity === 'bar' || tags.amenity === 'pub') return 'B';
  if (tags.amenity === 'pharmacy') return '+';
  if (tags.amenity === 'hospital') return 'H';
  if (tags.amenity === 'school' || tags.amenity === 'university') return 'S';
  if (tags.amenity === 'fuel') return 'F';
  if (tags.amenity === 'bank' || tags.amenity === 'atm') return '$';
  if (tags.amenity === 'parking') return 'P';
  if (tags.amenity === 'place_of_worship') return '*';
  if (tags.shop) return 'o';
  if (tags.tourism === 'hotel' || tags.tourism === 'hostel') return 'h';
  if (tags.amenity) return '.';
  return null;
}

// Classify elements once when data arrives (avoid re-sorting every render)
function classifyElements(elements) {
  var water = [], parks = [], buildings = [], roads = [], pois = [];
  for (var i = 0; i < elements.length; i++) {
    var el = elements[i];
    if (!el.tags) continue;
    if (el.type === 'node') {
      pois.push(el);
    } else if (el.type === 'way') {
      if (el.tags.natural === 'water' || el.tags.waterway) water.push(el);
      else if (el.tags.leisure === 'park') parks.push(el);
      else if (el.tags.building) buildings.push(el);
      else if (el.tags.highway) roads.push(el);
    }
  }
  return { water: water, parks: parks, buildings: buildings, roads: roads, pois: pois };
}

function buildOverpassQuery(bbox, zoom) {
  var b = bbox.s + ',' + bbox.w + ',' + bbox.n + ',' + bbox.e;
  var q = '[out:json][timeout:25];(';
  // Roads
  q += 'way["highway"~"motorway|trunk|primary|secondary|tertiary|residential|service|unclassified"](' + b + ');';
  // Footways + buildings only at the highest zoom — at the default zoom these
  // dominate the payload and make the server-side query time out (blank map).
  if (zoom >= 17) {
    q += 'way["highway"~"footway|path|cycleway|pedestrian"](' + b + ');';
    q += 'way["building"](' + b + ');';
  }
  // Water
  q += 'way["natural"="water"](' + b + ');';
  q += 'way["waterway"](' + b + ');';
  // Parks
  q += 'way["leisure"="park"](' + b + ');';
  // POIs
  q += 'node["amenity"](' + b + ');';
  if (zoom >= 16) {
    q += 'node["shop"](' + b + ');';
  }
  q += ');out body geom;';
  return q;
}

function getMapH(env) {
  // Consistent map area height: header ~48px, bottom bar BAR_H
  return env.h - 48 - BAR_H;
}

function fetchMapData(env) {
  // Already fetching? Don't drop this request — the view may have moved (e.g.
  // GPS just recentered from the default to the real location). Queue a refetch
  // for when the in-flight one lands, so we don't end up showing stale geometry
  // for a different area (blank map at the new center).
  if (_fetching) { _refetchPending = true; return; }
  var s = env.state;
  var bbox = getBBox(s.cx, s.cy, s.zoom, env.w, getMapH(env));
  var q = buildOverpassQuery(bbox, s.zoom);
  var url = 'https://overpass-api.de/api/interpreter?data=' + encodeURIComponent(q);
  _fetching = true;
  _fetchError = null;
  env.http(url, {}, function(res) {
    _fetching = false;
    if (res.error || !res.json) {
      _fetchError = res.error || 'API error';
    } else {
      _mapData = res.json.elements || [];
      _classified = classifyElements(_mapData);
      _lastBBox = bbox;
    }
    if (_refetchPending) { _refetchPending = false; fetchMapData(env); }
  });
}

function searchPlace(env, query) {
  var s = env.state;
  if (!query || _searching) return;
  _searching = true;
  _searchResults = [];
  var url = 'https://nominatim.openstreetmap.org/search?q=' + encodeURIComponent(query) + '&format=json&limit=5';
  env.http(url, { headers: { 'User-Agent': 'VibeOS-Map/1.0' } }, function(res) {
    _searching = false;
    if (res.json && res.json.length > 0) {
      _searchResults = res.json;
      // Jump to first result
      var r = res.json[0];
      s.cx = lon2x(parseFloat(r.lon), s.zoom);
      s.cy = lat2y(parseFloat(r.lat), s.zoom);
      s.mode = 'map';
      fetchMapData(env);
    } else {
      _searchResults = [];
      _searchError = 'No results';
    }
  });
}

function needsRefetch(env) {
  if (!_lastBBox || !_mapData) return true;
  var s = env.state;
  var bbox = getBBox(s.cx, s.cy, s.zoom, env.w, getMapH(env));
  // Refetch if we've panned significantly outside cached bbox
  var margin = (_lastBBox.e - _lastBBox.w) * 0.3;
  if (bbox.w < _lastBBox.w - margin || bbox.e > _lastBBox.e + margin ||
      bbox.s < _lastBBox.s - margin || bbox.n > _lastBBox.n + margin) {
    return true;
  }
  return false;
}

function centerOnLocation(s, loc) {
  s.lat = loc.lat;
  s.lon = loc.lon;
  s.cx = lon2x(s.lon, s.zoom);
  s.cy = lat2y(s.lat, s.zoom);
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
      mode: 'map',        // 'map' | 'search' | 'results'
      searchText: '',
      bookmarks: [],
      _gpsLocked: false,   // true after first GPS-based center
      _locateRequested: false // locate-me button pressed, waiting for fix
    });
    var s = env.state;

    // Search/results are transient views, not a persisted location. If a prior
    // session left mode='search' it would reopen stuck on the search screen
    // (and in a modal the only Back pops the whole modal, never exiting search).
    // Always open on the map itself.
    s.mode = 'map';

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

    // Clear transient data (in case of hot reload)
    _mapData = null;
    _classified = null;
    _lastBBox = null;
    _fetching = false;
    _refetchPending = false;
    _fetchError = null;
    _searching = false;
    _searchResults = [];
    _searchError = null;

    // Request fresh GPS fix (async; centers on arrival in render)
    requestLocation(env);

    loadPins(env);
    fetchMapData(env);
    env.timer(5000); // periodic refresh + location updates
  },

  render(ctx, env) {
    var W = env.w, H = env.h, s = env.state;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var inp = env.input;

    // Modal Back integration: when embedded, the host forwards a Back press as
    // '_modalBackToChild' if we're in a sub-view, so we pop search/results back
    // to the map instead of the host closing the whole modal. Then publish
    // '_modalSubview' so the host knows whether the next Back is ours or its.
    if (isEmbedded(env) && env.cacheShared) {
      if (env.cacheShared('_modalBackToChild')) {
        env.cacheShared('_modalBackToChild', null);
        s.mode = 'map';
      }
      env.cacheShared('_modalSubview', s.mode === 'map' ? 0 : 1);
    }

    // Auto-center on first GPS fix (handles the init() race)
    if (!s._gpsLocked && _gps.valid) {
      centerOnLocation(s, _gps);
      s._gpsLocked = true;
      fetchMapData(env);
    }

    // Handle deferred locate-me (fix arrives a frame or two after request)
    if (s._locateRequested && _gps.valid) {
      centerOnLocation(s, _gps);
      s._locateRequested = false;
      fetchMapData(env);
    }

    // Mode: search
    if (s.mode === 'search') {
      renderSearch(ctx, env);
      return;
    }
    if (s.mode === 'results') {
      renderResults(ctx, env);
      return;
    }

    // === MAP MODE ===
    var barY = H - BAR_H;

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

    // Search shortcut (F for find; / is unreachable on QWERTY keyboard)
    if (inp.key === 'f' || inp.key === 'F' || inp.key === '/' || inp.hit === 'search_btn') {
      s.mode = 'search';
      return;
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
        s._locateRequested = false;
        moved = true;
      }
    }

    if (moved && needsRefetch(env)) {
      fetchMapData(env);
    }

    // === TOP BAR (standard header) ===
    ctx.setColor('#000000');
    var hdrY = drawHeader(ctx, env, 'Map');
    // Zoom level + GPS indicator (right side of header)
    ctx.setFont(FONT.small);
    var hasGps = _gps.valid;
    var zoomText = 'Zoom ' + s.zoom;
    var zm = ctx.measureText(zoomText);
    rightText(ctx, zoomText, PAD + 2, W);
    if (hasGps) {
      ctx.fillCircle(W - PAD - zm.width - 12, PAD + 10, 4);
    }

    if (handleBack(env)) return;

    var mapTop = hdrY;
    var mapH = H - hdrY - BAR_H;

    // === MAP AREA ===
    ctx.clip(0, mapTop, W, mapH);

    // Draw map data
    if (_classified) {
      drawClassifiedMap(ctx, _classified, s.cx, s.cy, s.zoom, W, mapH, mapTop);
    }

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

    // Draw search result markers
    if (_searchResults && _searchResults.length > 0) {
      for (var i = 0; i < _searchResults.length; i++) {
        var r = _searchResults[i];
        var rp = toScreen(parseFloat(r.lat), parseFloat(r.lon), s.cx, s.cy, s.zoom, W, mapH);
        if (rp.x > -20 && rp.x < W + 20 && rp.y > -20 && rp.y < mapH + 20) {
          ctx.setColor('#000000');
          ctx.fillCircle(rp.x, rp.y + mapTop, 8);
          ctx.setColor('#FFFFFF');
          ctx.setFont(FONT.small, 'mono');
          ctx.fillText('' + (i + 1), rp.x - 4, rp.y + mapTop - 5);
        }
      }
    }

    // Draw curated food pins (labeled, on top of map data)
    if (_pins && _pins.length) {
      for (var pi = 0; pi < _pins.length; pi++) {
        var pin = _pins[pi];
        var pp = toScreen(pin.lat, pin.lon, s.cx, s.cy, s.zoom, W, mapH);
        if (pp.x < -30 || pp.x > W + 30 || pp.y < -20 || pp.y > mapH + 20) continue;
        drawFoodPin(ctx, pp.x, pp.y + mapTop, pin, W);
      }
    }

    ctx.unclip();

    // Coordinates + loading overlay (above bottom bar, with clearance from divider)
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    var overlayY = barY - FONT.small - 6;
    var cLat = y2lat(s.cy, s.zoom).toFixed(4);
    var cLon = x2lon(s.cx, s.zoom).toFixed(4);
    rightText(ctx, cLat + ', ' + cLon, overlayY, W);

    if (_fetching) {
      ctx.fillText('Loading...', PAD, overlayY);
    } else if (_fetchError) {
      ctx.fillText('Error: ' + _fetchError, PAD, overlayY);
    }

    // === BOTTOM BAR ===
    ctx.setColor('#000000');
    ctx.fillRect(0, barY, W, RULE);

    var btnY = barY + RULE;
    var btnSz = Math.max(72, H - btnY);
    ctx.setFont(FONT.body);

    // Zoom out
    drawButton(ctx, env, '-', PAD, btnY, btnSz, btnSz, 'zoom_out');

    // Zoom in
    drawButton(ctx, env, '+', PAD + btnSz + GAP, btnY, btnSz, btnSz, 'zoom_in');

    // Locate me
    drawButton(ctx, env, 'LOC', W - PAD - btnSz * 2 - GAP, btnY, btnSz, btnSz, 'locate_btn');

    // Search
    drawIconButton(ctx, env, 'search', W - PAD - btnSz, btnY, btnSz, btnSz, 'search_btn');
  },

  destroy(env) {
    env.cancelTimers();
    // Clear transient data
    _mapData = null;
    _classified = null;
    _lastBBox = null;
    _pins = null;
  }
};

// Teardrop pin with a white-haloed label. Tip sits exactly on (x, y).
// Starred pins get a faux-bold label so the two late-night picks stand out.
function drawFoodPin(ctx, x, y, pin, W) {
  var r = 7, cy = y - 12;
  ctx.setColor('#000000');
  ctx.fillCircle(x, cy, r);
  ctx.fillPolygon([x - 5, cy + 3, x + 5, cy + 3, x, y]);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(x, cy, 3);

  ctx.setFont(FONT.small);
  var name = pin.name || '';
  var tm = ctx.measureText(name);
  var lx = x + r + 4;
  if (lx + tm.width + 6 > W - 4) lx = x - r - 4 - tm.width - 4; // flip near right edge
  var ly = cy - Math.floor(FONT.small / 2);
  ctx.setColor('#FFFFFF');
  ctx.fillRect(lx - 2, ly - 2, tm.width + 6, FONT.small + 6);
  ctx.setColor('#000000');
  ctx.fillText(name, lx + 1, ly);
  if (pin.star) ctx.fillText(name, lx + 2, ly); // faux-bold
}

function drawClassifiedMap(ctx, cl, cx, cy, zoom, W, H, offsetY) {
  ctx.setColor('#000000');

  // Draw water as dashed outline
  for (var i = 0; i < cl.water.length; i++) {
    drawWayDashed(ctx, cl.water[i], cx, cy, zoom, W, H, offsetY, 6);
  }

  // Draw parks as dotted outline
  for (var i = 0; i < cl.parks.length; i++) {
    drawWayDashed(ctx, cl.parks[i], cx, cy, zoom, W, H, offsetY, 3);
  }

  // Draw buildings as solid outline
  for (var i = 0; i < cl.buildings.length; i++) {
    drawWayOutline(ctx, cl.buildings[i], cx, cy, zoom, W, H, offsetY);
  }

  // Draw roads — all solid black, weight encodes class
  for (var i = 0; i < cl.roads.length; i++) {
    var rd = cl.roads[i];
    var w = roadWidth(rd.tags.highway);
    drawWayLine(ctx, rd, cx, cy, zoom, W, H, offsetY, w);
  }

  // Draw road labels at high zoom
  if (zoom >= 17) {
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    for (var i = 0; i < cl.roads.length; i++) {
      var rd = cl.roads[i];
      if (!rd.tags.name) continue;
      var geom = rd.geometry;
      if (!geom || geom.length < 2) continue;
      var mid = Math.floor(geom.length / 2);
      var p = toScreen(geom[mid].lat, geom[mid].lon, cx, cy, zoom, W, H);
      if (p.x > 10 && p.x < W - 50 && p.y > 10 && p.y < H - 10) {
        ctx.fillText(rd.tags.name, p.x + 2, p.y + offsetY - 3);
      }
    }
  }

  // Draw generic OSM POIs (only at zoom >= 17) — but suppress them entirely
  // when curated pins are overlaid, so they don't clutter / compete with them.
  if (zoom >= 17 && !(_pins && _pins.length)) {
    ctx.setFont(FONT.small, 'mono');
    for (var i = 0; i < cl.pois.length; i++) {
      var poi = cl.pois[i];
      var sym = poiSymbol(poi.tags);
      if (!sym) continue;
      var p = toScreen(poi.lat, poi.lon, cx, cy, zoom, W, H);
      if (p.x < -10 || p.x > W + 10 || p.y < -10 || p.y > H + 10) continue;
      ctx.setColor('#000000');
      ctx.fillCircle(p.x, p.y + offsetY, 6);
      ctx.setColor('#FFFFFF');
      ctx.fillText(sym, p.x - 3, p.y + offsetY - 5);

      if (zoom >= 18 && poi.tags.name) {
        ctx.setColor('#000000');
        ctx.setFont(FONT.small);
        ctx.fillText(poi.tags.name, p.x + 8, p.y + offsetY - 4);
        ctx.setFont(FONT.small, 'mono');
      }
    }
  }
}

function drawWayLine(ctx, way, cx, cy, zoom, W, H, offsetY, width) {
  var geom = way.geometry;
  if (!geom || geom.length < 2) return;
  for (var i = 0; i < geom.length - 1; i++) {
    var a = toScreen(geom[i].lat, geom[i].lon, cx, cy, zoom, W, H);
    var b = toScreen(geom[i + 1].lat, geom[i + 1].lon, cx, cy, zoom, W, H);
    // Cull offscreen segments
    if ((a.x < -50 && b.x < -50) || (a.x > W + 50 && b.x > W + 50)) continue;
    if ((a.y < -50 && b.y < -50) || (a.y > H + 50 && b.y > H + 50)) continue;
    for (var w = 0; w < width; w++) {
      ctx.drawLine(a.x, a.y + offsetY + w, b.x, b.y + offsetY + w);
    }
  }
}

function drawWayOutline(ctx, way, cx, cy, zoom, W, H, offsetY) {
  var geom = way.geometry;
  if (!geom || geom.length < 2) return;
  for (var i = 0; i < geom.length - 1; i++) {
    var a = toScreen(geom[i].lat, geom[i].lon, cx, cy, zoom, W, H);
    var b = toScreen(geom[i + 1].lat, geom[i + 1].lon, cx, cy, zoom, W, H);
    if ((a.x < -50 && b.x < -50) || (a.x > W + 50 && b.x > W + 50)) continue;
    if ((a.y < -50 && b.y < -50) || (a.y > H + 50 && b.y > H + 50)) continue;
    ctx.drawLine(a.x, a.y + offsetY, b.x, b.y + offsetY);
  }
}

function drawWayDashed(ctx, way, cx, cy, zoom, W, H, offsetY, dashLen) {
  var geom = way.geometry;
  if (!geom || geom.length < 2) return;
  var pts = [];
  for (var i = 0; i < geom.length; i++) {
    var p = toScreen(geom[i].lat, geom[i].lon, cx, cy, zoom, W, H);
    p.y += offsetY;
    pts.push(p);
  }
  var n = pts.length;
  for (var i = 0; i < n - 1; i++) {
    var a = pts[i], b = pts[i + 1];
    var dx = b.x - a.x, dy = b.y - a.y;
    var len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1) continue;
    var ux = dx / len, uy = dy / len;
    for (var d = 0; d < len; d += dashLen * 2) {
      var x1 = a.x + ux * d, y1 = a.y + uy * d;
      var dEnd = Math.min(d + dashLen, len);
      var x2 = a.x + ux * dEnd, y2 = a.y + uy * dEnd;
      ctx.drawLine(x1, y1, x2, y2);
    }
  }
}

function drawWayFilled(ctx, way, cx, cy, zoom, W, H, offsetY) {
  var geom = way.geometry;
  if (!geom || geom.length < 3) return;

  var pts = [];
  for (var i = 0; i < geom.length; i++) {
    var p = toScreen(geom[i].lat, geom[i].lon, cx, cy, zoom, W, H);
    p.y += offsetY;
    pts.push(p);
  }

  // Draw the outline (scanline fill is too expensive)
  for (var i = 0; i < pts.length - 1; i++) {
    ctx.drawLine(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
  }
  if (pts.length > 2) {
    ctx.drawLine(pts[pts.length - 1].x, pts[pts.length - 1].y, pts[0].x, pts[0].y);
  }
}

function renderSearch(ctx, env) {
  var W = env.w, H = env.h, s = env.state;

  // Handle back: Escape/back button → map mode (not nav pop)
  if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
    s.mode = 'map';
    return;
  }

  var y = drawHeader(ctx, env, 'Search');

  // Text field
  y += GAP;
  if (env.input.key && env.input.key !== 'Enter' && env.input.key !== 'Backspace') {
    if (env.input.text) {
      s.searchText += env.input.text;
    }
  }
  if (env.input.key === 'Backspace') {
    s.searchText = s.searchText.slice(0, -1);
  }
  if (env.input.key === 'Enter' && s.searchText.length > 0) {
    searchPlace(env, s.searchText);
    s.mode = 'results';
    return;
  }

  drawTextField(ctx, env, s.searchText, PAD, y, W - PAD * 2, 40, 'search_field', { focused: true, placeholder: 'Search places...' });
  y += 50;

  // Search button
  drawButton(ctx, env, 'SEARCH', PAD, y, W - PAD * 2, 48, 'do_search', { filled: true });
  if (env.input.hit === 'do_search' && s.searchText.length > 0) {
    searchPlace(env, s.searchText);
    s.mode = 'results';
    return;
  }
  y += 60;

  // Recent bookmarks
  if (s.bookmarks.length > 0) {
    ctx.setFont(FONT.body);
    ctx.fillText('Bookmarks', PAD, y);
    y += GAP + FONT.body;
    for (var i = 0; i < s.bookmarks.length && i < 5; i++) {
      var bk = s.bookmarks[i];
      var label = bk.label + ' (' + bk.lat.toFixed(3) + ', ' + bk.lon.toFixed(3) + ')';
      drawButton(ctx, env, label, PAD, y, W - PAD * 2, 48, 'bk:' + i);
      if (env.input.hit === 'bk:' + i) {
        s.cx = lon2x(bk.lon, s.zoom);
        s.cy = lat2y(bk.lat, s.zoom);
        s.mode = 'map';
        fetchMapData(env);
        return;
      }
      y += 56;
    }
  }

  // Hint
  ctx.setFont(FONT.small);
  centerText(ctx, 'Type a place name, address, or coordinates', H - 60, W);
}

function renderResults(ctx, env) {
  var W = env.w, H = env.h, s = env.state;

  // Handle back: Escape/back button → map mode (not nav pop)
  if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
    s.mode = 'map';
    return;
  }

  var y = drawHeader(ctx, env, 'Results');

  if (_searching) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Searching...', y + 40, W);
    return;
  }

  if (_searchError) {
    ctx.setFont(FONT.body);
    centerText(ctx, _searchError, y + 40, W);
    y += 80;
    drawButton(ctx, env, 'BACK TO MAP', PAD, y, W - PAD * 2, 48, 'back_map', { filled: true });
    if (env.input.hit === 'back_map') {
      s.mode = 'map';
      _searchError = null;
    }
    return;
  }

  if (!_searchResults || _searchResults.length === 0) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'No results found', y + 40, W);
    y += 80;
    drawButton(ctx, env, 'BACK TO MAP', PAD, y, W - PAD * 2, 48, 'back_map', { filled: true });
    if (env.input.hit === 'back_map') s.mode = 'map';
    return;
  }

  y += GAP;
  ctx.setFont(FONT.small);
  ctx.fillText('Showing ' + _searchResults.length + ' results for "' + s.searchText + '"', PAD, y);
  y += GAP + FONT.small + GAP;

  for (var i = 0; i < _searchResults.length; i++) {
    var r = _searchResults[i];
    var name = r.display_name || '';
    if (name.length > 45) name = name.substring(0, 42) + '...';

    env.hitZone(PAD, y, W - PAD * 2, 60, 'result:' + i);
    if (env.input.hit === 'result:' + i) {
      s.cx = lon2x(parseFloat(r.lon), s.zoom);
      s.cy = lat2y(parseFloat(r.lat), s.zoom);
      s.mode = 'map';
      fetchMapData(env);
      return;
    }

    // Result card
    ctx.setColor('#000000');
    ctx.strokeRect(PAD, y, W - PAD * 2, 56);
    ctx.setFont(FONT.body);
    var numLabel = (i + 1) + '. ';
    ctx.fillText(numLabel, PAD + 8, y + 6);
    ctx.setFont(FONT.small);
    var shortName = name.substring(0, 35);
    var rest = name.substring(35);
    ctx.fillText(shortName, PAD + 30, y + 8);
    if (rest) {
      ctx.fillText(rest, PAD + 30, y + 26);
    }
    // Coords
    ctx.setFont(FONT.small);
    ctx.fillText(parseFloat(r.lat).toFixed(4) + ', ' + parseFloat(r.lon).toFixed(4), PAD + 30, y + 40);

    y += 64;
  }

  y += GAP;
  drawButton(ctx, env, 'NEW SEARCH', PAD, y, (W - PAD * 2 - GAP) / 2, 48, 'new_search');
  drawButton(ctx, env, 'BACK TO MAP', W / 2 + GAP / 2, y, (W - PAD * 2 - GAP) / 2, 48, 'back_map');

  if (env.input.hit === 'new_search') {
    s.searchText = '';
    s.mode = 'search';
  }
  if (env.input.hit === 'back_map') {
    s.mode = 'map';
  }
}
