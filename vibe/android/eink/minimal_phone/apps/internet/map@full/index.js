// Map — OpenStreetMap vector map viewer
// Overpass API for geometry, Nominatim for search

var TILE_SIZE = 256;
var MIN_ZOOM = 13;
var MAX_ZOOM = 18;
var PAN_PX = 80;
var DETAIL_ZOOM = 18; // e-ink: dense buildings/paths only at the closest zoom
var MAP_PAD = 50;

var ZOOM_STYLE = {
  13: { buildings: false, paths: false, roadLabels: false, poiLabels: false, maxRoadLabels: 0, roadScale: 0.7 },
  14: { buildings: false, paths: false, roadLabels: false, poiLabels: false, maxRoadLabels: 0, roadScale: 0.75 },
  15: { buildings: false, paths: false, roadLabels: false, poiLabels: false, maxRoadLabels: 0, roadScale: 0.8 },
  16: { buildings: false, paths: false, roadLabels: false, poiLabels: false, maxRoadLabels: 0, roadScale: 0.85 },
  17: { buildings: true, paths: true, roadLabels: 'major', poiLabels: false, maxRoadLabels: 9, roadScale: 0.9 },
  18: { buildings: true, paths: true, roadLabels: true, poiLabels: 'symbol', maxRoadLabels: 16, roadScale: 1.0 }
};

// Transient data — kept out of env.state to avoid JSON serialization
var _mapData = null;       // raw Overpass elements
var _classified = null;    // {water, parks, buildings, roads, pois}
var _lastBBox = null;
var _fetching = false;
var _refetchPending = false;
var _fetchError = null;
var _fetchFailedAt = 0;     // when the last fetch failed; drives the retry
var RETRY_MS = 15000;      // retry a failed fetch this often while nothing is drawn
// The public Overpass server answers "502 ... at capacity" / 429 / 504 under
// load (seen for whole minutes in October 2026), which left the iPad review on
// "Loading..." and then a vague error. A failed fetch rotates to the next
// instance for the retry instead of hammering the same full queue.
var OVERPASS = ['https://overpass-api.de/api/interpreter',
                'https://overpass.private.coffee/api/interpreter',
                'https://overpass.kumi.systems/api/interpreter'];
var _endpoint = 0;
function serverBusy(res) {
  var st = res && res.status;
  return st === 429 || st === 502 || st === 503 || st === 504;
}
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

// Get bounding box in lat/lon from screen center
function getBBox(cx, cy, zoom, W, H) {
  var minLon = x2lon(cx - W / 2, zoom);
  var maxLon = x2lon(cx + W / 2, zoom);
  var maxLat = y2lat(cy - H / 2, zoom);
  var minLat = y2lat(cy + H / 2, zoom);
  return { s: minLat, w: minLon, n: maxLat, e: maxLon };
}

// --- Basemap disk cache + prefetch --------------------------------------
// Overpass is a slow shared public API and the fetched geometry only lived in
// process memory (cleared on every open / hot reload), so each open was a cold
// multi-second fetch against a blank screen. Persist each successful fetch to
// disk keyed by zoom + snapped center, and on open paint the covering tile
// instantly, only re-hitting the network when there's no cache or it's aging.
var CACHE_DIR = 'cache/map';
var CACHE_TTL_MS = 30 * 24 * 3600 * 1000;   // beyond this, cache is unusable
var CACHE_REVALIDATE_MS = 24 * 3600 * 1000; // paint instantly, refetch if older
var PREFETCH = 1.4;                          // fetch a margin so short pans hit
// Cap cache payloads: low zooms (13-15) return tens of thousands of elements
// (a z13 tile is ~27MB of geometry). Parsing that synchronously in init on
// device chokes the JS engine and blanks the map, so only cache tiles small enough that
// the parse+classify is cheap. Bigger areas just refetch (the common reopen
// case is street-level, which is well under the cap).
var CACHE_MAX_BYTES = 1200000;              // ~1.2MB serialized (skip write/read)
var CACHE_MAX_FILES = 16;                   // LRU-evict beyond this

function mapNow(env) {
  var t = env.system && env.system.time;
  if (t instanceof Date) return t.getTime();
  if (typeof t === 'number') return t;
  return 0;
}

// Grow a lat/lon bbox about its center by a linear factor.
function expandBBox(bbox, f) {
  var cLon = (bbox.w + bbox.e) / 2, cLat = (bbox.s + bbox.n) / 2;
  var hw = (bbox.e - bbox.w) / 2 * f, hh = (bbox.n - bbox.s) / 2 * f;
  return { w: cLon - hw, e: cLon + hw, s: cLat - hh, n: cLat + hh };
}

function bboxCovers(outer, inner) {
  return outer.w <= inner.w && outer.e >= inner.e &&
         outer.s <= inner.s && outer.n >= inner.n;
}

// Snap the center (world pixels at this zoom) to a tile grid so reopening the
// same place lands on the same file. Grid resolution scales with zoom.
function cacheKey(s) {
  var gx = Math.floor(s.cx / TILE_SIZE);
  var gy = Math.floor(s.cy / TILE_SIZE);
  return CACHE_DIR + '/z' + s.zoom + '_' + gx + '_' + gy + '.json';
}

// Keep the cache dir bounded: drop all but the most-recently-written tiles.
function evictCache(env) {
  try {
    var list = env.fs && env.fs.readDirStat && env.fs.readDirStat(CACHE_DIR);
    if (!list) return;
    var files = list.filter(function (e) { return !e.isDir; })
                    .sort(function (a, b) { return b.mtime - a.mtime; });
    for (var i = CACHE_MAX_FILES; i < files.length; i++) {
      if (env.fs.unlink) env.fs.unlink(CACHE_DIR + '/' + files[i].name);
    }
  } catch (e) {}
}

function writeCache(env, key, bbox, zoom, elements) {
  try {
    if (!env.fs || !env.fs.write) return;
    var payload = JSON.stringify({
      z: zoom, bbox: bbox, ts: mapNow(env), elements: elements
    });
    // Too big to be worth caching — the parse on the next open would cost more
    // than the refetch it saves. Leave it uncached.
    if (payload.length > CACHE_MAX_BYTES) return;
    env.fs.write(key, payload);
    evictCache(env);
  } catch (e) {}
}

// Load geometry from disk if a cached tile at this zoom covers the current
// viewport and isn't past its usable window. Returns {elements, bbox, age}.
function loadCache(env) {
  try {
    var s = env.state;
    var key = cacheKey(s);
    // Never parse an oversized tile (e.g. one left by an older build) on the
    // init path — that's exactly what blanks the map. Drop it and refetch.
    var st = env.fs && env.fs.stat && env.fs.stat(key);
    if (st && st.size > CACHE_MAX_BYTES) {
      if (env.fs.unlink) env.fs.unlink(key);
      return null;
    }
    var raw = env.fs && env.fs.read && env.fs.read(key);
    if (!raw) return null;
    var d = JSON.parse(raw);
    if (!d || d.z !== s.zoom || !d.bbox || !d.elements) return null;
    var view = getBBox(s.cx, s.cy, s.zoom, env.w, getMapH(env));
    if (!bboxCovers(d.bbox, view)) return null;
    var age = mapNow(env) - (d.ts || 0);
    if (age < 0 || age > CACHE_TTL_MS) return null;
    return { elements: d.elements, bbox: d.bbox, age: age };
  } catch (e) { return null; }
}

// Paint the current view from disk cache if possible; returns the cache age in
// ms (so the caller can decide whether to revalidate), or null on a miss.
function primeFromCache(env) {
  var c = loadCache(env);
  if (!c) return null;
  _mapData = c.elements;
  _classified = classifyElements(_mapData);
  _lastBBox = c.bbox;
  return c.age;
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

function roadRank(highway) {
  if (highway === 'motorway' || highway === 'trunk') return 6;
  if (highway === 'primary') return 5;
  if (highway === 'secondary') return 4;
  if (highway === 'tertiary' || highway === 'residential') return 3;
  if (highway === 'unclassified') return 2;
  if (highway === 'service') return 1;
  return 0;
}

function getStyle(zoom, visiblePins) {
  var style = ZOOM_STYLE[zoom] || ZOOM_STYLE[DETAIL_ZOOM];
  if (!visiblePins) return style;
  return {
    buildings: zoom >= 17,
    paths: zoom >= 17,
    roadLabels: false,
    poiLabels: false,
    maxRoadLabels: 0,
    roadScale: style.roadScale
  };
}

function roadDrawWidth(highway, style) {
  var rank = roadRank(highway);
  var scaled = Math.round(roadWidth(highway) * (style.roadScale || 1));
  if (rank >= 4) return Math.max(3, scaled);
  if (rank >= 3) return Math.max(2, scaled);
  if (rank >= 1) return 1;
  return 1;
}

function isDetailRoad(highway) {
  return highway === 'footway' || highway === 'path' ||
         highway === 'cycleway' || highway === 'pedestrian';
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
  // Ask for what this zoom can actually draw.
  //
  // The bbox grows ~4x per zoom step out, so the flat "every road class plus
  // every amenity node" query below was fine at street zoom and catastrophic
  // at city zoom: opening the map over New York at z13 pulled a 37MB Overpass
  // response, which then had to be JSON-parsed inside the JS engine. On the phone that
  // is minutes of GC thrash behind a "Loading..." label -- the map never
  // appeared. None of that data was drawable anyway: service roads and
  // unnamed shop nodes are illegible at z13, and on e-ink they are noise.
  var roads = zoom >= 16
    ? 'motorway|trunk|primary|secondary|tertiary|residential|service|unclassified'
    : (zoom >= 14 ? 'motorway|trunk|primary|secondary|tertiary|residential'
                  : 'motorway|trunk|primary|secondary');
  q += 'way["highway"~"' + roads + '"](' + b + ');';
  // Buildings are useful context at close street zooms. Paths wait until the
  // highest zoom because they clutter the e-ink basemap quickly.
  if (zoom >= 17) {
    q += 'way["building"](' + b + ');';
  }
  if (zoom >= 17) {
    q += 'way["highway"~"footway|path|cycleway|pedestrian"](' + b + ');';
  }
  // Water. Every ditch and stream is a waterway; at city zoom only the big
  // ones are drawable, and they are what the map is oriented by.
  q += 'way["natural"="water"](' + b + ');';
  q += zoom >= 15 ? 'way["waterway"](' + b + ');'
                  : 'way["waterway"~"river|canal"](' + b + ');';
  // Parks
  q += 'way["leisure"="park"](' + b + ');';
  // POIs. A label needs a name to be worth a pin, and below street zoom there
  // is no room to print one, so don't pay to download them.
  if (zoom >= 16) {
    q += 'node["amenity"](' + b + ');';
    q += 'node["shop"](' + b + ');';
  } else if (zoom >= 14) {
    q += 'node["amenity"]["name"](' + b + ');';
  }
  q += ');out body geom;';
  return q;
}

function getMapH(env) {
  // Keep fetch bounds aligned with the full-bleed map area. Controls float on
  // top of the map instead of consuming map height.
  return Math.max(200, env.h - 48);
}

function fetchMapData(env) {
  // Already fetching? Don't drop this request — the view may have moved (e.g.
  // GPS just recentered from the default to the real location). Queue a refetch
  // for when the in-flight one lands, so we don't end up showing stale geometry
  // for a different area (blank map at the new center).
  if (_fetching) { _refetchPending = true; return; }
  // No network at all (host says so): don't burn a request to learn it.
  if (netUnavailable(env)) { _fetchError = NET_OFFLINE_MSG; _fetchFailedAt = Date.now(); return; }
  var s = env.state;
  // Fetch a margin larger than the viewport so short pans stay inside the
  // cached bbox (needsRefetch keys off _lastBBox), and snapshot the cache key
  // now — the center may drift before the async reply lands.
  // The prefetch margin is area, not distance: 1.4x each way is 2x the data.
  // Worth it at street zoom, where a pan is a few blocks; wasteful at city
  // zoom, where the bbox is already tens of kilometres across.
  var prefetch = s.zoom >= 15 ? PREFETCH : 1.1;
  // The bbox is in screen pixels, so a 1640x2262 iPad asks for ~8x the
  // ground of the 600x800 phone at the same zoom -- Overpass is then the slow
  // part. Big canvases already cover their pans; skip the margin there.
  if (env.w * env.h > 1500000) prefetch = 1.0;
  var bbox = expandBBox(getBBox(s.cx, s.cy, s.zoom, env.w, getMapH(env)), prefetch);
  var zoom = s.zoom;
  var key = cacheKey(s);
  var q = buildOverpassQuery(bbox, zoom);
  var url = OVERPASS[_endpoint % OVERPASS.length];
  _fetching = true;
  _fetchError = null;
  env.http(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'VibeOS-Map/1.0'
    },
    body: 'data=' + encodeURIComponent(q)
  }, function(res) {
    _fetching = false;
    if (res.error || !res.json) {
      // Human line on screen; the raw transport text (e.g. "curl exit 6") only
      // goes to the log.
      _endpoint++;   // busy or timed out: the retry asks the next instance
      _fetchError = isNetError(res) ? netErrorText(res, env)
        : serverBusy(res) ? 'Map server busy - retrying' : 'Map service unavailable';
      _fetchFailedAt = Date.now();
      var raw = netErrorDetail(res);
      if (raw) env.log('map: overpass fetch failed: ' + raw);
    } else {
      _mapData = res.json.elements || [];
      _classified = classifyElements(_mapData);
      _lastBBox = bbox;
      writeCache(env, key, bbox, zoom, _mapData);
    }
    if (_refetchPending) { _refetchPending = false; fetchMapData(env); }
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
  var z = MAX_ZOOM;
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
  if (!fitPinsView(env)) return false;
  fetchMapData(env);
  return true;
}

function hasVisiblePins(cx, cy, zoom, W, H) {
  if (!_pins || !_pins.length) return false;
  for (var i = 0; i < _pins.length; i++) {
    var pin = _pins[i];
    var p = toScreen(pin.lat, pin.lon, cx, cy, zoom, W, H);
    if (p.x >= -30 && p.x <= W + 30 && p.y >= -20 && p.y <= H + 20) return true;
  }
  return false;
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

  if (moved && needsRefetch(env)) {
    // Paint instantly from a cached tile at the new view/zoom — so zoom stays
    // responsive even while an earlier fetch is still in flight (which would
    // otherwise only queue a refetch and leave the new zoom un-updated). Only
    // hit the slow Overpass API on a cache miss or when the tile is aging.
    var moveAge = primeFromCache(env);
    if (moveAge === null || moveAge > CACHE_REVALIDATE_MS) fetchMapData(env);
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

    // Clear transient data (in case of hot reload)
    _mapData = null;
    _classified = null;
    _lastBBox = null;
    _fetching = false;
    _refetchPending = false;
    _fetchError = null;

    // Request fresh GPS fix (async; centers on arrival in render)
    requestLocation(env);

    loadPins(env);
    // With a curated overlay present, frame all its pins instead of the GPS
    // dot — the user opened the map to see the places. Lock out the late-GPS
    // auto-recenter so the fix arriving a beat later can't yank the view away
    // (LOC button still recenters on demand).
    if (_pins && _pins.length) {
      s._gpsLocked = true;
      fitPinsView(env); // set the view; cache/fetch decided just below
    }
    // Instant paint from disk cache when a tile covers this view; only hit the
    // slow Overpass API on a miss or when the cache is aging (paint-then-refresh).
    var cacheAge = primeFromCache(env);
    if (cacheAge === null || cacheAge > CACHE_REVALIDATE_MS) {
      fetchMapData(env);
    }
    env.timer(5000); // periodic refresh + location updates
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
        fetchMapData(env);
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
      fetchMapData(env);
    }

    // Auto-center on first GPS fix (handles the init() race)
    if (!s._gpsLocked && _gps.valid) {
      centerOnLocation(s, _gps);
      s._gpsLocked = true;
      fetchMapData(env);
    }

    // Handle deferred locate-me (fix arrives a frame or two after request)
    if (finishLocate(s)) {
      fetchMapData(env);
    }

    // A failed fetch with nothing on screen (offline at open, network back
    // later): retry on the 5s refresh timer instead of staying blank until
    // the next pan.
    if (_fetchError && !_classified && !_fetching && Date.now() - _fetchFailedAt > RETRY_MS) {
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

    // Draw map data
    var visiblePins = hasVisiblePins(s.cx, s.cy, s.zoom, W, mapH);

    if (_classified) {
      drawClassifiedMap(ctx, _classified, s.cx, s.cy, s.zoom, W, mapH, mapTop, visiblePins);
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
    if (_fetching) status = 'Loading...';
    else if (_fetchError) status = _classified ? _fetchError + ' - cached map' : _fetchError;
    else if (netUnavailable(env) && !_classified) status = NET_OFFLINE_MSG;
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
    var credit = 'OpenStreetMap contributors';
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
    // Clear transient data
    _mapData = null;
    _classified = null;
    _lastBBox = null;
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

function mapLabelFits(rect, W, H, offsetY) {
  return rect.x >= 2 && rect.x + rect.w <= W - 2 &&
         rect.y >= offsetY + 4 && rect.y + rect.h <= offsetY + H - 4;
}

function normalizeLabelName(name) {
  return (name || '').toLowerCase().replace(/\s+/g, ' ').trim();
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

function drawClassifiedMap(ctx, cl, cx, cy, zoom, W, H, offsetY, visiblePins) {
  var style = getStyle(zoom, visiblePins);

  // Area layers first: light grayscale fills plus outlines survive e-ink better
  // than dense black hatching, and keep the road/label layers readable.
  for (var i = 0; i < cl.water.length; i++) {
    drawArea(ctx, cl.water[i], cx, cy, zoom, W, H, offsetY, '#F3F3F3', 'water');
  }
  for (var i = 0; i < cl.parks.length; i++) {
    drawArea(ctx, cl.parks[i], cx, cy, zoom, W, H, offsetY, '#E8E8E8', 'park');
  }
  if (style.buildings) {
    for (var i = 0; i < cl.buildings.length; i++) {
      drawArea(ctx, cl.buildings[i], cx, cy, zoom, W, H, offsetY, '#FFFFFF', 'building', zoom);
    }
  }

  var roads = cl.roads.slice().sort(function(a, b) {
    return roadRank(a.tags.highway) - roadRank(b.tags.highway);
  });

  // Roads use casing: black edge + white center. On e-ink this preserves the
  // street network without turning major roads into solid black bands.
  for (var i = 0; i < roads.length; i++) {
    var rd = roads[i];
    if (!style.paths && isDetailRoad(rd.tags.highway)) continue;
    drawRoad(ctx, rd, cx, cy, zoom, W, H, offsetY, style);
  }

  drawRoadLabels(ctx, roads, cx, cy, zoom, W, H, offsetY, style);

  // Draw generic OSM POIs only when there is no curated overlay competing.
  if (style.poiLabels && !(_pins && _pins.length)) {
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
    }
  }
}

function drawRoadLabels(ctx, roads, cx, cy, zoom, W, H, offsetY, style) {
  if (!style.roadLabels) return;

  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var labelBoxes = [];
  var seenNames = {};
  var candidates = [];

  for (var i = 0; i < roads.length; i++) {
    var rd = roads[i];
    var name = rd.tags.name;
    if (!name) continue;
    var key = normalizeLabelName(name);
    if (seenNames[key]) continue;
    if (style.roadLabels === 'major' && roadRank(rd.tags.highway) < 3) continue;
    var tm = ctx.measureText(name);
    var cand = roadLabelCandidate(rd, name, tm, cx, cy, zoom, W, H, offsetY);
    if (!cand) continue;
    cand.rank = roadRank(rd.tags.highway);
    cand.key = key;
    candidates.push(cand);
  }

  candidates.sort(function(a, b) {
    if (b.rank !== a.rank) return b.rank - a.rank;
    return b.score - a.score;
  });

  var placed = 0;
  for (var i = 0; i < candidates.length && placed < style.maxRoadLabels; i++) {
    var c = candidates[i];
    if (seenNames[c.key]) continue;
    if (!mapLabelFits(c.rect, W, H, offsetY) || !rectIsFree(c.rect, labelBoxes)) continue;
    labelBoxes.push(c.rect);
    seenNames[c.key] = true;
    placed++;
    if (ctx.fillTextRotated) {
      ctx.fillTextRotated(c.name, c.origin.x, c.origin.y, c.angle);
    } else {
      ctx.fillText(c.name, c.rect.x + 2, c.rect.y + 1);
    }
  }
}

function roadLabelCandidate(road, name, tm, cx, cy, zoom, W, H, offsetY) {
  var pts = projectWay(road, cx, cy, zoom, W, H, offsetY, 2);
  if (pts.length < 2) return null;

  var best = null;
  for (var i = 0; i < pts.length - 1; i++) {
    var a = pts[i], b = pts[i + 1];
    if ((a.x < -10 && b.x < -10) || (a.x > W + 10 && b.x > W + 10)) continue;
    if ((a.y < offsetY - 10 && b.y < offsetY - 10) || (a.y > offsetY + H + 10 && b.y > offsetY + H + 10)) continue;
    var dx = b.x - a.x, dy = b.y - a.y;
    var len = Math.sqrt(dx * dx + dy * dy);
    if (len < Math.min(70, tm.width * 0.7)) continue;
    var horizontalPenalty = Math.abs(dy) * 0.75;
    var angle = Math.atan2(dy, dx);
    if (angle > Math.PI / 2) angle -= Math.PI;
    if (angle < -Math.PI / 2) angle += Math.PI;
    if (Math.abs(angle) > 0.75) continue;
    var score = len - horizontalPenalty;
    if (!best || score > best.score) {
      best = { a: a, b: b, score: score, angle: angle };
    }
  }
  if (!best) return null;

  var mx = (best.a.x + best.b.x) / 2;
  var my = (best.a.y + best.b.y) / 2;
  var localCx = tm.width / 2;
  var localCy = FONT.small / 2;
  var c = Math.cos(best.angle);
  var s = Math.sin(best.angle);
  var ox = mx - localCx * c + localCy * s;
  var oy = my - localCx * s - localCy * c;
  var padX = Math.abs(localCx * c) + Math.abs(localCy * s) + 4;
  var padY = Math.abs(localCx * s) + Math.abs(localCy * c) + 4;
  return {
    name: name,
    score: best.score,
    angle: best.angle,
    origin: { x: ox, y: oy },
    rect: {
      x: mx - padX,
      y: my - padY,
      w: padX * 2,
      h: padY * 2
    }
  };
}

function drawRoad(ctx, road, cx, cy, zoom, W, H, offsetY, style) {
  var highway = road.tags.highway;
  var rank = roadRank(highway);
  var width = roadDrawWidth(highway, style);
  var pts = projectWay(road, cx, cy, zoom, W, H, offsetY, rank >= 3 ? 1.5 : 2.5);
  if (pts.length < 2) return;
  if (isDetailRoad(highway) && pathScreenLength(pts) < 18) return;

  if (rank >= 3) {
    drawPointPath(ctx, pts, '#000000', width + (rank >= 4 ? 2 : 1));
    drawPointPath(ctx, pts, '#FFFFFF', Math.max(1, width));
    if (rank >= 4) drawPointPath(ctx, pts, '#000000', 1);
  } else if (rank >= 1) {
    drawPointPath(ctx, pts, '#000000', 1);
  } else {
    drawPointPathDashed(ctx, pts, 4);
  }
}

function pathScreenLength(pts) {
  var total = 0;
  for (var i = 0; i < pts.length - 1; i++) {
    var dx = pts[i + 1].x - pts[i].x;
    var dy = pts[i + 1].y - pts[i].y;
    total += Math.sqrt(dx * dx + dy * dy);
  }
  return total;
}

function drawArea(ctx, way, cx, cy, zoom, W, H, offsetY, fill, kind, mapZoom) {
  var pts = projectWay(way, cx, cy, zoom, W, H, offsetY, kind === 'building' ? 1.5 : 2);
  if (pts.length < 3) return;
  var bounds = pointBounds(pts);
  if (bounds.maxX < -MAP_PAD || bounds.minX > W + MAP_PAD ||
      bounds.maxY < offsetY - MAP_PAD || bounds.minY > offsetY + H + MAP_PAD) return;

  var flat = [];
  for (var i = 0; i < pts.length; i++) {
    flat.push(pts[i].x, pts[i].y);
  }
  ctx.setColor(fill);
  ctx.fillPolygon(flat);

  if (kind === 'park') drawParkDots(ctx, pts, bounds, W, H, offsetY);
  else if (kind === 'building') drawBuildingPattern(ctx, pts, bounds, W, H, offsetY, mapZoom);
  if (kind === 'water') drawPointPathDashed(ctx, pts, 7);
  else drawPointPath(ctx, pts, '#000000', 1);
}

function drawBuildingPattern(ctx, pts, bounds, W, H, offsetY, mapZoom) {
  ctx.setColor('#000000');
  var clip = { x: -4, y: offsetY, w: W + 8, h: H };
  if (mapZoom >= DETAIL_ZOOM) {
    fillPolygonHatch(ctx, pts, { clip: clip, spacing: 4, sample: 2, lineWidth: 1 });
  } else {
    fillPolygonStipple(ctx, pts, { clip: clip });
  }
}

function drawParkDots(ctx, pts, bounds, W, H, offsetY) {
  ctx.setColor('#D8D8D8');
  var step = 18;
  var minX = Math.max(bounds.minX, -4);
  var maxX = Math.min(bounds.maxX, W + 4);
  var minY = Math.max(bounds.minY, offsetY);
  var maxY = Math.min(bounds.maxY, offsetY + H);
  for (var y = minY; y <= maxY; y += step) {
    for (var x = minX + ((Math.floor(y / step) % 2) * 9); x <= maxX; x += step) {
      if (pointInPolygon(x, y, pts)) ctx.fillRect(x, y, 2, 2);
    }
  }
}

function pointInPolygon(x, y, pts) {
  var inside = false;
  for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    var xi = pts[i].x, yi = pts[i].y;
    var xj = pts[j].x, yj = pts[j].y;
    var intersect = ((yi > y) !== (yj > y)) &&
      (x < (xj - xi) * (y - yi) / ((yj - yi) || 1) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointBounds(pts) {
  var b = { minX: pts[0].x, maxX: pts[0].x, minY: pts[0].y, maxY: pts[0].y };
  for (var i = 1; i < pts.length; i++) {
    if (pts[i].x < b.minX) b.minX = pts[i].x;
    if (pts[i].x > b.maxX) b.maxX = pts[i].x;
    if (pts[i].y < b.minY) b.minY = pts[i].y;
    if (pts[i].y > b.maxY) b.maxY = pts[i].y;
  }
  return b;
}

function projectWay(way, cx, cy, zoom, W, H, offsetY, minDist) {
  var geom = way.geometry;
  if (!geom || geom.length < 2) return [];
  var pts = [];
  var last = null;
  var min2 = minDist * minDist;
  for (var i = 0; i < geom.length; i++) {
    var p = toScreen(geom[i].lat, geom[i].lon, cx, cy, zoom, W, H);
    p.y += offsetY;
    if (last) {
      var dx = p.x - last.x, dy = p.y - last.y;
      if (dx * dx + dy * dy < min2 && i < geom.length - 1) continue;
    }
    pts.push(p);
    last = p;
  }
  return pts;
}

function drawPointPath(ctx, pts, color, width) {
  if (pts.length < 2) return;
  ctx.setColor(color);
  ctx.setLineWidth(width);
  for (var i = 0; i < pts.length - 1; i++) {
    ctx.drawLine(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
  }
  ctx.setLineWidth(1);
}

function drawPointPathDashed(ctx, pts, dashLen) {
  if (pts.length < 2) return;
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  for (var i = 0; i < pts.length - 1; i++) {
    var a = pts[i], b = pts[i + 1];
    var dx = b.x - a.x, dy = b.y - a.y;
    var len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1) continue;
    var ux = dx / len, uy = dy / len;
    for (var d = 0; d < len; d += dashLen * 2) {
      var end = Math.min(d + dashLen, len);
      ctx.drawLine(a.x + ux * d, a.y + uy * d, a.x + ux * end, a.y + uy * end);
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
