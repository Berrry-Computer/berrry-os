// Map — OpenStreetMap vector map viewer
// Overpass API for geometry, Nominatim for search

var TILE_SIZE = 256;
var MIN_ZOOM = 13;
var MAX_ZOOM = 18;
var PAN_PX = 80;

// Mercator projection helpers
function lon2x(lon, zoom) {
  return ((lon + 180) / 360) * Math.pow(2, zoom) * TILE_SIZE;
}
function lat2y(lat, zoom) {
  var r = lat * Math.PI / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * Math.pow(2, zoom) * TILE_SIZE;
}
function x2lon(x, zoom) {
  return x / (Math.pow(2, zoom) * TILE_SIZE) * 360 - 180;
}
function y2lat(y, zoom) {
  var n = Math.PI - 2 * Math.PI * y / (Math.pow(2, zoom) * TILE_SIZE);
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

function buildOverpassQuery(bbox, zoom) {
  var b = bbox.s + ',' + bbox.w + ',' + bbox.n + ',' + bbox.e;
  var q = '[out:json][timeout:10];(';
  // Roads
  q += 'way["highway"~"motorway|trunk|primary|secondary|tertiary|residential|service|unclassified"](' + b + ');';
  // Footways only at higher zoom
  if (zoom >= 16) {
    q += 'way["highway"~"footway|path|cycleway|pedestrian"](' + b + ');';
  }
  // Buildings at high zoom
  if (zoom >= 16) {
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

function fetchMapData(env) {
  var s = env.state;
  if (s._fetching) return;
  var bbox = getBBox(s.cx, s.cy, s.zoom, env.w, env.h - 96);
  var q = buildOverpassQuery(bbox, s.zoom);
  var url = 'https://overpass-api.de/api/interpreter?data=' + encodeURIComponent(q);
  s._fetching = true;
  s._fetchError = null;
  env.http(url, {}, function(res) {
    s._fetching = false;
    if (res.error || !res.json) {
      s._fetchError = res.error || 'API error';
      return;
    }
    s._mapData = res.json.elements || [];
    s._lastBBox = bbox;
  });
}

function searchPlace(env, query) {
  var s = env.state;
  if (!query || s._searching) return;
  s._searching = true;
  s._searchResults = [];
  var url = 'https://nominatim.openstreetmap.org/search?q=' + encodeURIComponent(query) + '&format=json&limit=5';
  env.http(url, { headers: { 'User-Agent': 'VibeOS-Map/1.0' } }, function(res) {
    s._searching = false;
    if (res.json && res.json.length > 0) {
      s._searchResults = res.json;
      // Jump to first result
      var r = res.json[0];
      s.cx = lon2x(parseFloat(r.lon), s.zoom);
      s.cy = lat2y(parseFloat(r.lat), s.zoom);
      s.mode = 'map';
      fetchMapData(env);
    } else {
      s._searchResults = [];
      s._searchError = 'No results';
    }
  });
}

function needsRefetch(env) {
  var s = env.state;
  if (!s._lastBBox || !s._mapData) return true;
  var bbox = getBBox(s.cx, s.cy, s.zoom, env.w, env.h - 96);
  // Refetch if we've panned significantly outside cached bbox
  var margin = (s._lastBBox.e - s._lastBBox.w) * 0.3;
  if (bbox.w < s._lastBBox.w - margin || bbox.e > s._lastBBox.e + margin ||
      bbox.s < s._lastBBox.s - margin || bbox.n > s._lastBBox.n + margin) {
    return true;
  }
  return false;
}

export default {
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
      _mapData: null,
      _lastBBox: null,
      _fetching: false,
      _fetchError: null,
      _searching: false,
      _searchResults: [],
      _searchError: null,
      _selectedPoi: null,
      bookmarks: []
    });
    var s = env.state;

    // Use GPS location if available, otherwise keep default
    if (env.location && env.location.valid) {
      s.lat = env.location.lat;
      s.lon = env.location.lon;
    }

    // Init center from lat/lon
    s.cx = lon2x(s.lon, s.zoom);
    s.cy = lat2y(s.lat, s.zoom);

    // Request fresh GPS fix
    if (env.locationRequest) env.locationRequest();

    fetchMapData(env);
    env.timer(5000); // periodic refresh + location updates
  },

  render(ctx, env) {
    var W = env.w, H = env.h, s = env.state;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var inp = env.input;

    // Mode: search
    if (s.mode === 'search') {
      renderSearch(ctx, env);
      return;
    }
    if (s.mode === 'results') {
      renderResults(ctx, env);
      return;
    }

    // === MAP MODE LAYOUT ===
    // Top bar: 48px (back button + title + zoom level)
    // Map area: 48 to H-48
    // Bottom bar: 48px (coords + zoom buttons + search)
    var topH = 48;
    var barH = 48;
    var mapTop = topH;
    var mapH = H - topH - barH;
    var barY = H - barH;

    // Handle input
    var moved = false;
    if (inp.key === 'w' || inp.key === 'W') { s.cy -= PAN_PX; moved = true; }
    if (inp.key === 's' || inp.key === 'S') { s.cy += PAN_PX; moved = true; }
    if (inp.key === 'a' || inp.key === 'A') { s.cx -= PAN_PX; moved = true; }
    if (inp.key === 'd' || inp.key === 'D') { s.cx += PAN_PX; moved = true; }

    // Zoom
    if (inp.key === 'e' || inp.key === '=' || inp.key === '+') {
      if (s.zoom < MAX_ZOOM) {
        var cLon = x2lon(s.cx, s.zoom);
        var cLat = y2lat(s.cy, s.zoom);
        s.zoom++;
        s.cx = lon2x(cLon, s.zoom);
        s.cy = lat2y(cLat, s.zoom);
        moved = true;
      }
    }
    if (inp.key === 'q' || inp.key === '-') {
      if (s.zoom > MIN_ZOOM) {
        var cLon = x2lon(s.cx, s.zoom);
        var cLat = y2lat(s.cy, s.zoom);
        s.zoom--;
        s.cx = lon2x(cLon, s.zoom);
        s.cy = lat2y(cLat, s.zoom);
        moved = true;
      }
    }

    // Search shortcut
    if (inp.key === '/' || inp.hit === 'search_btn') {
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

    // Touch zoom buttons
    if (inp.hit === 'zoom_in') {
      if (s.zoom < MAX_ZOOM) {
        var cLon = x2lon(s.cx, s.zoom);
        var cLat = y2lat(s.cy, s.zoom);
        s.zoom++;
        s.cx = lon2x(cLon, s.zoom);
        s.cy = lat2y(cLat, s.zoom);
        moved = true;
      }
    }
    if (inp.hit === 'zoom_out') {
      if (s.zoom > MIN_ZOOM) {
        var cLon = x2lon(s.cx, s.zoom);
        var cLat = y2lat(s.cy, s.zoom);
        s.zoom--;
        s.cx = lon2x(cLon, s.zoom);
        s.cy = lat2y(cLat, s.zoom);
        moved = true;
      }
    }

    if (moved && needsRefetch(env)) {
      fetchMapData(env);
    }

    // === TOP BAR (standard header) ===
    ctx.setColor('#000000');
    var hdrY = drawHeader(ctx, env, 'MAP');
    // Zoom level (right side of header)
    ctx.setFont(FONT.small);
    rightText(ctx, 'Z' + s.zoom, PAD + 2, W);
    topH = hdrY;
    mapTop = hdrY;
    mapH = H - hdrY - barH;

    if (handleBack(env)) return;

    // === MAP AREA ===
    ctx.clip(0, mapTop, W, mapH);

    // Draw map data
    if (s._mapData) {
      drawMapElements(ctx, s._mapData, s.cx, s.cy, s.zoom, W, mapH, mapTop);
    }

    // Draw center crosshair
    ctx.setColor('#000000');
    ctx.setAlpha(0.4);
    var crossY = mapTop + Math.floor(mapH / 2);
    ctx.fillRect(W / 2 - 8, crossY - 1, 16, 2);
    ctx.fillRect(W / 2 - 1, crossY - 8, 2, 16);
    ctx.setAlpha(1.0);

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
    if (s._searchResults && s._searchResults.length > 0) {
      for (var i = 0; i < s._searchResults.length; i++) {
        var r = s._searchResults[i];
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

    ctx.unclip();

    // Loading/error indicator (just above bottom bar)
    if (s._fetching) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      ctx.fillText('Loading...', PAD, barY - 8 - FONT.small);
    }
    if (s._fetchError) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      ctx.fillText('Error: ' + s._fetchError, PAD, barY - 8 - FONT.small);
    }

    // === BOTTOM BAR (48px) ===
    ctx.setColor('#000000');
    ctx.fillRect(0, barY, W, RULE);

    // Layout: [- ] [+ ] coords ... [search]
    // Buttons are 44x44 with 2px top margin inside bar
    var btnY = barY + RULE + 1;
    var btnSz = 44;

    // Zoom out (left)
    drawButton(ctx, env, '-', PAD, btnY, btnSz, btnSz, 'zoom_out');

    // Zoom in
    drawButton(ctx, env, '+', PAD + btnSz + GAP, btnY, btnSz, btnSz, 'zoom_in');

    // Coordinates (center area, between zoom buttons and search)
    var coordX = PAD + btnSz * 2 + GAP * 2 + GAP;
    var cLat = y2lat(s.cy, s.zoom).toFixed(4);
    var cLon = x2lon(s.cx, s.zoom).toFixed(4);
    ctx.setFont(FONT.small);
    ctx.fillText(cLat + ',', coordX, btnY + 6);
    ctx.fillText(cLon, coordX, btnY + 6 + FONT.small + 2);

    // Locate me button
    drawButton(ctx, env, '@', W - PAD - btnSz * 2 - GAP, btnY, btnSz, btnSz, 'locate_btn');

    // Search button (right)
    drawIconButton(ctx, env, 'search', W - PAD - btnSz, btnY, btnSz, btnSz, 'search_btn');

    // Handle locate me
    if (inp.hit === 'locate_btn' || inp.key === 'l') {
      if (env.locationRequest) env.locationRequest();
      if (env.location && env.location.valid) {
        s.lat = env.location.lat;
        s.lon = env.location.lon;
        s.cx = lon2x(s.lon, s.zoom);
        s.cy = lat2y(s.lat, s.zoom);
        fetchMapData(env);
      }
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function drawMapElements(ctx, elements, cx, cy, zoom, W, H, offsetY) {
  // Sort: water/parks first, then buildings, then roads, then POIs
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

  // Draw water (light gray fill)
  ctx.setColor('#CCCCCC');
  for (var i = 0; i < water.length; i++) {
    drawWayFilled(ctx, water[i], cx, cy, zoom, W, H, offsetY);
  }

  // Draw parks (stipple pattern)
  ctx.setColor('#DDDDDD');
  for (var i = 0; i < parks.length; i++) {
    drawWayFilled(ctx, parks[i], cx, cy, zoom, W, H, offsetY);
  }

  // Draw buildings
  ctx.setColor('#999999');
  for (var i = 0; i < buildings.length; i++) {
    drawWayOutline(ctx, buildings[i], cx, cy, zoom, W, H, offsetY);
    // Fill very lightly
    ctx.setAlpha(0.2);
    drawWayFilled(ctx, buildings[i], cx, cy, zoom, W, H, offsetY);
    ctx.setAlpha(1.0);
    ctx.setColor('#999999');
  }

  // Draw roads
  for (var i = 0; i < roads.length; i++) {
    var rd = roads[i];
    var w = roadWidth(rd.tags.highway);
    var color = (w >= 4) ? '#000000' : '#666666';
    ctx.setColor(color);
    drawWayLine(ctx, rd, cx, cy, zoom, W, H, offsetY, w);
  }

  // Draw road labels at high zoom
  if (zoom >= 17) {
    ctx.setColor('#000000');
    ctx.setFont(11);
    for (var i = 0; i < roads.length; i++) {
      var rd = roads[i];
      if (!rd.tags.name) continue;
      var geom = rd.geometry;
      if (!geom || geom.length < 2) continue;
      // Label at midpoint
      var mid = Math.floor(geom.length / 2);
      var p = toScreen(geom[mid].lat, geom[mid].lon, cx, cy, zoom, W, H);
      if (p.x > 10 && p.x < W - 50 && p.y > 10 && p.y < H - 10) {
        ctx.fillText(rd.tags.name, p.x + offsetY * 0 + 2, p.y + offsetY - 3);
      }
    }
  }

  // Draw POIs (only at zoom >= 17 to avoid clutter)
  if (zoom >= 17) {
    ctx.setFont(FONT.small, 'mono');
    for (var i = 0; i < pois.length; i++) {
      var poi = pois[i];
      var sym = poiSymbol(poi.tags);
      if (!sym) continue;
      var p = toScreen(poi.lat, poi.lon, cx, cy, zoom, W, H);
      if (p.x < -10 || p.x > W + 10 || p.y < -10 || p.y > H + 10) continue;
      // Small marker
      ctx.setColor('#000000');
      ctx.fillCircle(p.x, p.y + offsetY, 6);
      ctx.setColor('#FFFFFF');
      ctx.fillText(sym, p.x - 3, p.y + offsetY - 5);

      // Label at very high zoom
      if (zoom >= 18 && poi.tags.name) {
        ctx.setColor('#000000');
        ctx.setFont(12);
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
    // Draw thick line by drawing multiple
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

function drawWayFilled(ctx, way, cx, cy, zoom, W, H, offsetY) {
  // Simple scanline fill for polygons
  var geom = way.geometry;
  if (!geom || geom.length < 3) return;

  // Convert to screen coords
  var pts = [];
  var minY = 99999, maxY = -99999;
  for (var i = 0; i < geom.length; i++) {
    var p = toScreen(geom[i].lat, geom[i].lon, cx, cy, zoom, W, H);
    p.y += offsetY;
    pts.push(p);
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }

  // Clamp to visible area
  minY = Math.max(Math.floor(minY), offsetY);
  maxY = Math.min(Math.ceil(maxY), offsetY + H);

  // Simple: just draw the outline for now (scanline fill is expensive)
  for (var i = 0; i < pts.length - 1; i++) {
    ctx.drawLine(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
  }
  // Close polygon
  if (pts.length > 2) {
    ctx.drawLine(pts[pts.length - 1].x, pts[pts.length - 1].y, pts[0].x, pts[0].y);
  }
}

function renderSearch(ctx, env) {
  var W = env.w, H = env.h, s = env.state;
  var y = drawHeader(ctx, env, 'SEARCH');

  // Text field
  y += GAP;
  if (env.input.key && env.input.key !== 'Enter' && env.input.key !== 'Escape' && env.input.key !== 'Backspace') {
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
  drawButton(ctx, env, 'SEARCH', PAD, y, W - PAD * 2, 44, 'do_search', { filled: true });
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
      drawButton(ctx, env, label, PAD, y, W - PAD * 2, 36, 'bk:' + i);
      if (env.input.hit === 'bk:' + i) {
        s.cx = lon2x(bk.lon, s.zoom);
        s.cy = lat2y(bk.lat, s.zoom);
        s.mode = 'map';
        fetchMapData(env);
        return;
      }
      y += 42;
    }
  }

  // Hint
  ctx.setFont(FONT.small);
  ctx.setAlpha(0.5);
  centerText(ctx, 'Type a place name, address, or coordinates', H - 60, W);
  ctx.setAlpha(1.0);
}

function renderResults(ctx, env) {
  var W = env.w, H = env.h, s = env.state;
  var y = drawHeader(ctx, env, 'RESULTS');

  if (s._searching) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Searching...', y + 40, W);
    return;
  }

  if (s._searchError) {
    ctx.setFont(FONT.body);
    centerText(ctx, s._searchError, y + 40, W);
    y += 80;
    drawButton(ctx, env, 'BACK TO MAP', PAD, y, W - PAD * 2, 44, 'back_map', { filled: true });
    if (env.input.hit === 'back_map') {
      s.mode = 'map';
      s._searchError = null;
    }
    return;
  }

  if (!s._searchResults || s._searchResults.length === 0) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'No results found', y + 40, W);
    y += 80;
    drawButton(ctx, env, 'BACK TO MAP', PAD, y, W - PAD * 2, 44, 'back_map', { filled: true });
    if (env.input.hit === 'back_map') s.mode = 'map';
    return;
  }

  y += GAP;
  ctx.setFont(FONT.small);
  ctx.fillText('Showing ' + s._searchResults.length + ' results for "' + s.searchText + '"', PAD, y);
  y += GAP + FONT.small + GAP;

  for (var i = 0; i < s._searchResults.length; i++) {
    var r = s._searchResults[i];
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
    // Split name into two lines if needed
    var shortName = name.substring(0, 35);
    var rest = name.substring(35);
    ctx.fillText(shortName, PAD + 30, y + 8);
    if (rest) {
      ctx.fillText(rest, PAD + 30, y + 26);
    }
    // Coords
    ctx.setFont(12);
    ctx.setAlpha(0.5);
    ctx.fillText(parseFloat(r.lat).toFixed(4) + ', ' + parseFloat(r.lon).toFixed(4), PAD + 30, y + 40);
    ctx.setAlpha(1.0);

    y += 64;
  }

  y += GAP;
  drawButton(ctx, env, 'NEW SEARCH', PAD, y, (W - PAD * 2 - GAP) / 2, 40, 'new_search');
  drawButton(ctx, env, 'BACK TO MAP', W / 2 + GAP / 2, y, (W - PAD * 2 - GAP) / 2, 40, 'back_map');

  if (env.input.hit === 'new_search') {
    s.searchText = '';
    s.mode = 'search';
  }
  if (env.input.hit === 'back_map') {
    s.mode = 'map';
  }
}
