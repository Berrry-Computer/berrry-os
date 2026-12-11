// E-ink map renderer for OpenMapTiles-schema vector tiles (lib/_maptiles.js).
// Tiles are lib/_mvt.js packed layers: a feature is (layer l, index i).
//
//   var maprender = require('./_maprender.js');
//   maprender.draw(ctx, env, [{tile, ox, oy, size}, ...], {zoom, boxes, top, bottom, w, h});
//
// Road-atlas style: white land, white roads with black casings, gray water,
// light gray parks and blocks. Black text on white plates, never gray text.
// ox/oy place each tile's top-left on screen; size is its edge in px. zoom is
// the map's zoom on the 256px world (app.map's s.zoom), which picks widths
// and what is shown. It may be fractional: widths and fades follow it
// continuously (zlerp), zoom tables use the whole zoom below it (zget). boxes collects label rects (callers can seed it so
// their own labels win); labels stay between top and bottom. w/h are the
// canvas being drawn (default the screen): a texture wider than the screen
// must pass its own, or everything past env.w is culled.
// detailZoom (default zoom) picks what is shown (buildings, road and name
// ranks, POIs): a dense screen shows more at the same ground scale. zoom keeps
// picking widths and text sizes. cull {x0, y0, x1, y1} is the canvas rect
// features are drawn for (default the whole canvas; labels still stay between
// top and bottom, left and right: the visible part of a texture with a
// margin); labels: false draws no text (a stand-in tile). color: true on a
// color panel (LCD): green parks, blue water, warm arterials; e-ink keeps the
// grays, and nothing reads by color alone.

var BG = '#FFFFFF', WATER = '#B8B8B8', PARK = '#E4E4E4', BLOCK = '#D0D0D0', EDGE = '#808080', INK = '#000000';
var GRAY = { water: WATER, park: PARK, shore: INK, major: BG, arterial: BG };
var COLOR = { water: '#A9CBEA', park: '#CDE5BD', shore: '#5F8FC0', major: '#F7DC8E', arterial: '#FCEFC4' };
var _pal = GRAY;

// Text and label spacing scale with zoom by ZOOM_SCALE (1 at zoom 17).
var ZOOM_SCALE = { 11: 0.3, 12: 0.32, 13: 0.38, 14: 0.45, 15: 0.6, 16: 0.78, 17: 1, 18: 1.25, 19: 1.6, 20: 2 };
var ROAD_RANK = { path: 0, track: 1, service: 2, rail: 3, transit: 3, minor: 4, tertiary: 5,
                  secondary: 6, primary: 7, trunk: 8, motorway: 9 };
// Road widths in dp (px at scale 1) by class, zoom 11..20, geometric between
// whole zooms (roadDp): one curve per class, so a fractional zoom has its own
// width and no class jumps in weight between neighbouring zooms. FILL is the
// road's inside, CASE the outline on each side. Close to OpenMapTiles
// "bright" (GL zoom + 1: its 512 px tiles), side streets a little lighter.
// Widths grow 1.3-1.6x a zoom (the ground 2x): a pinch's stretched texture
// is a little heavier than the repaint that replaces it, not 2x.
//                  z11  12   13   14   15   16   17   18   19   20
var ROAD_FILL = {
  motorway:  [2.6, 3.2, 4.0, 5.0, 6.2, 7.6, 9.4, 12.5, 16.5, 21],
  trunk:     [2.4, 3.0, 3.7, 4.6, 5.8, 7.2, 9.0, 12,  16,  20.5],
  primary:   [2.0, 2.6, 3.3, 4.2, 5.3, 6.7, 8.5, 11.3, 15, 19.5],
  secondary: [1.6, 2.1, 2.8, 3.6, 4.6, 6.0, 7.6, 10.2, 13.6, 18],
  tertiary:  [1.1, 1.5, 2.0, 2.7, 3.6, 4.8, 6.4, 8.6, 11.6, 15.5],
  minor:     [0.5, 0.7, 1.0, 1.5, 2.2, 3.3, 4.8, 6.8, 9.4, 13],
  service:   [0.35, 0.4, 0.5, 0.7, 1.0, 1.6, 2.5, 3.6, 5.1, 7]
};
var ROAD_CASE = {
  major:   [0.9, 0.9, 0.95, 1.0, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6],
  minor:   [0.6, 0.6, 0.6, 0.65, 0.7, 0.75, 0.85, 0.95, 1.05, 1.15]
};
// The zoom each road class shows from, on every screen (a dense one shows no
// more roads than its ground scale carries: the grid only gets thinner).
// Monotonic by rank, so zooming in never takes a road away. The tiles carry
// minor streets from data zoom 12 and service roads from 13 (OpenMapTiles).
// A class fades in from the land color over ROAD_FADE zooms from there.
var ROAD_MINZ = { motorway: 0, trunk: 0, primary: 8, secondary: 9, tertiary: 11, minor: 12,
                  service: 14, rail: 15, transit: 15, track: 15, path: 15 };
var ROAD_FADE = 1;
// Colors by class, LCD (light streets, warm arterials, outlines a shade
// darker than the fill, as Google and Apple draw them) and e-ink (white
// roads, black outlines on the arterials, side streets a single gray line
// that darkens to ink, outlined from detail zoom 17). LCD road whites are
// off-neutral so the paper palette leaves them white on the paper land.
var ROAD_LCD = {
  motorway: ['#F5CB6A', '#B98A35'], trunk: ['#F6D47E', '#BE9140'], primary: ['#F7DC8E', '#C49A4B'],
  secondary: ['#FBEBB8', '#C8AC6E'], tertiary: ['#FFFFFE', '#B3A994'], minor: ['#FFFFFE', '#CCC3B1'],
  service: ['#FFFFFE', '#CFC7B8']
};
var LCD_LAND = '#F5F0E6';
var MINOR_LIGHT = '#A0A0A0';
// Names: tertiary and up through detail zoom 15, side streets from 16.
var MIN_NAME_RANK = { 11: 8, 12: 7, 13: 7, 14: 6, 15: 5, 16: 4, 17: 0, 18: 0, 19: 0, 20: 0 };
// POIs by zoom: worst rank shown and how many labels to try.
// A downtown z14 tile ranks ~5000 POIs; ranks past 250 are ordinary shops.
var POI_RANK = { 17: 60, 18: 1e9, 19: 1e9, 20: 1e9 };
var POI_MAX = { 17: 40, 18: 100, 19: 200, 20: 200 };

// Profile (draw's o.prof): pmark(k) adds the ms since the last mark to _P[k].
var _P = null, _pt = 0;
function pmark(k) { if (!_P) return; var n = Date.now(); _P[k] = (_P[k] || 0) + n - _pt; _pt = n; }

// ctx.setColor only when the color changes: area fills alternate between few.
var _color = null;
function setColor(ctx, c) {
  if (c !== _color) { _color = c; ctx.setColor(c); }
}

// table[z] for a fractional z: geometric between the whole zooms around it.
function zlerp(table, z) {
  var a = Math.floor(z), f = z - a, va = zget(table, a);
  if (!f) return va;
  return va * Math.pow(zget(table, a + 1) / va, f);
}

function mixHex(a, b, t) {
  var x = parseInt(a.slice(1), 16), y = parseInt(b.slice(1), 16), out = 0;
  for (var sh = 16; sh >= 0; sh -= 8) {
    var ca = (x >> sh) & 255, cb = (y >> sh) & 255;
    out = out * 256 + Math.round(ca + (cb - ca) * t);
  }
  return '#' + (0x1000000 + out).toString(16).slice(1).toUpperCase();
}

// table[z] for the whole zoom at or below z (zoom is fractional at rest).
function zget(table, z) {
  z = Math.floor(z);
  if (table[z] != null) return table[z];
  return z < 11 ? table[11] : table[20];
}

// POI classes (OpenMapTiles poi.class) -> map symbol. Street furniture and
// stops are left out: on a street map they bury the places people look for.
var POI_SKIP = { bus: 1, railway: 1, ferry_terminal: 1, waste_basket: 1, bicycle_parking: 1,
                 parking: 1, gate: 1, post: 1, information: 1, pitch: 1, bench: 1, toilets: 1,
                 atm: 1, telephone: 1, recycling: 1, drinking_water: 1, entrance: 1,
                 bicycle_rental: 1, car_sharing: 1, charging_station: 1, office: 1 };
var POI_SYMBOL = { cafe: '☕', restaurant: '🍴', fast_food: '🍔', bar: '🍸', beer: '🍺',
                   ice_cream: '🍦', bakery: '🥐', lodging: '🛏', grocery: '🛒', shop: '🛍',
                   clothing_store: '👕', pharmacy: '⚕', hospital: '✚', bank: '$',
                   museum: '🏛', art_gallery: '🖼', theatre: '🎭', cinema: '🎬', music: '♫',
                   library: '📚', school: '✎', college: '✎', place_of_worship: '✝',
                   park: '🌳', garden: '🌳', fuel: '⛽', attraction: '★', town_hall: '🏛' };

// Features of `layer` whose bounding box touches the view (t.view, in tile
// units, set by draw), as fn(t, l, i, extent). At street zoom a view is
// ~1/16 of a tile.
function forFeatures(tiles, layer, fn) {
  for (var i = 0; i < tiles.length; i++) {
    var t = tiles[i], l = t.tile[layer], v = t.view;
    if (!l) continue;
    var k = (l.extent || 4096) / 4096, box = l.box;
    var vx0 = v.x0 * k, vy0 = v.y0 * k, vx1 = v.x1 * k, vy1 = v.y1 * k;
    for (var j = 0; j < l.n; j++) {
      var b = j * 4;
      if (box[b + 2] < vx0 || box[b] > vx1 || box[b + 3] < vy0 || box[b + 1] > vy1) continue;
      fn(t, l, j, l.extent || 4096);
    }
  }
}

function prop(l, key, i) { var c = l.props[key]; return c ? c[i] : undefined; }

// Ring r of a layer as an Int16Array view (no copy).
function ringOf(l, r) { return l.pts.subarray(l.at[r], l.at[r + 1]); }

// Heading-up (o.rot): every screen point turns about the pivot o.px, o.py by
// -o.rot, here and nowhere else (firstPoint, screenRing, fillArea); labels
// are placed at the turned point and stay upright. null when north is up.
var _rot = null;
// Screen density (env.scale, >= 1): label text, symbols, road and outline
// widths are px at scale 1 and grow with it, like the rest of the UI.
var _s = 1;
function px(n) { return Math.max(1, Math.round(n * _s)); }
var _rotBuf = new Float32Array(4096);

function turn(x, y) {
  var r = _rot, dx = x - r.px, dy = y - r.py;
  return [r.px + dx * r.c - dy * r.s, r.py + dx * r.s + dy * r.c];
}

// The first point of feature i (points and labels have one).
function firstPoint(t, l, i, extent) {
  var k = t.size / extent, q = l.at[l.rings[i]];
  var x = t.ox + l.pts[q] * k, y = t.oy + l.pts[q + 1] * k;
  return _rot ? turn(x, y) : [x, y];
}

function screenRing(t, ring, extent) {
  var k = t.size / extent, out = new Array(ring.length), r = _rot;
  for (var i = 0; i < ring.length; i += 2) {
    var x = t.ox + ring[i] * k, y = t.oy + ring[i + 1] * k;
    if (r) { var dx = x - r.px, dy = y - r.py; x = r.px + dx * r.c - dy * r.s; y = r.py + dx * r.s + dy * r.c; }
    out[i] = x; out[i + 1] = y;
  }
  return out;
}

// A turned ring in a reused buffer, for the typed fillPolygon (no allocation
// per building on a heading-up frame).
function turnedRing(t, src, extent) {
  var k = t.size / extent, r = _rot, n = src.length;
  if (_rotBuf.length < n) _rotBuf = new Float32Array(n * 2);
  for (var i = 0; i < n; i += 2) {
    var dx = t.ox + src[i] * k - r.px, dy = t.oy + src[i + 1] * k - r.py;
    _rotBuf[i] = r.px + dx * r.c - dy * r.s;
    _rotBuf[i + 1] = r.py + dx * r.s + dy * r.c;
  }
  return _rotBuf.subarray(0, n);
}

// Outer rings fill with `color`; holes (l.hole, from the decoder) punch back
// to the land. The tile ring goes to ctx.fillPolygon as-is with its scale and
// offset, so the engine transforms and culls it (a z16 downtown view fills
// ~15k building rings; this is most of a paint).
// An engine older than the typed fillPolygon (function length 1) gets screen
// coordinates in a plain array instead.
function fillArea(ctx, env, t, l, f, extent, color, lod) {
  var k = t.size / extent, holes = l.hole, typed = ctx.fillPolygon.length >= 4, rb = lod ? l.rbox : null;
  for (var i = l.rings[f]; i < l.rings[f + 1]; i++) {
    if (l.at[i + 1] - l.at[i] < 6) continue;
    var hole = holes && holes[i];
    // lod (buildings): a ring under lod px both ways is its box, one rect
    // and no polygon; a hole that small is left out. At zoom 15 a z14 tile's
    // buildings are 7k rings, a quarter of them under 4 px.
    if (rb && !_rot) {
      var b = i * 4, bw = (rb[b + 2] - rb[b]) * k, bh = (rb[b + 3] - rb[b + 1]) * k;
      if (bw < lod && bh < lod) {
        if (hole) continue;
        var rx = Math.round(t.ox + rb[b] * k), ry = Math.round(t.oy + rb[b + 1] * k);
        setColor(ctx, color);
        ctx.fillRect(rx, ry, Math.max(1, Math.round(t.ox + rb[b + 2] * k) - rx), Math.max(1, Math.round(t.oy + rb[b + 3] * k) - ry));
        continue;
      }
    }
    var src = ringOf(l, i);
    setColor(ctx, hole ? BG : color);
    if (_rot) {
      if (typed) ctx.fillPolygon(turnedRing(t, src, extent), 1, 0, 0);
      else ctx.fillPolygon(screenRing(t, src, extent));
    } else if (typed) ctx.fillPolygon(src, k, t.ox, t.oy);
    else ctx.fillPolygon(screenRing(t, src, extent));
  }
}

function offTile(a, b, extent) {
  return (a <= 0 && b <= 0) || (a >= extent && b >= extent);
}

// cut: polygons are clipped at the tile buffer, so their outlines run along
// it; skip segments that lie outside or on the tile edge.
// Fallback (an older engine, a turned view, building outlines with
// minSize): points are projected into a reused buffer (no array per ring),
// offscreen and (minSize) tiny rings are skipped before any draw call. A
// segment is a drawLine; from 4 px a disc at each vertex rounds the joins.
var _lineBuf = new Float32Array(4096);
// minSize: skip a ring whose screen box is smaller than that both ways.
// An engine whose strokePolyline takes a tile ring as-is (scale, offset,
// tolerance, tile cut: 7 arguments) strokes each ring in one call, round
// joined (draw sets the caps and joins); _fast is set per draw.
var _fast = false;
function strokeRings(ctx, env, t, l, f, extent, w, cut, minSize) {
  ctx.setLineWidth(w);
  var k = t.size / extent, r = _rot, W = env.w, H = env.h, disc = w >= 4, hw = w / 2, tol = Math.max(1.5, w * 0.35);
  if (_fast && !r && !minSize) {
    for (var fi = l.rings[f]; fi < l.rings[f + 1]; fi++) {
      if (l.at[fi + 1] - l.at[fi] < 4) continue;
      ctx.strokePolyline(ringOf(l, fi), false, k, t.ox, t.oy, cut ? 0 : tol, cut ? extent : 0);
    }
    return;
  }
  for (var i = l.rings[f]; i < l.rings[f + 1]; i++) {
    var src = ringOf(l, i), n = src.length;
    if (n < 4) continue;
    if (_lineBuf.length < n) _lineBuf = new Float32Array(n * 2);
    var buf = _lineBuf, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, m = 0;
    // Uncut lines drop vertices within tol px of the last one kept (1.5 px,
    // a third of a wide road's width): at low zoom a street is dozens of
    // points per pixel run, each a drawLine and a disc.
    for (var q = 0; q < n; q += 2) {
      var x = t.ox + src[q] * k, y = t.oy + src[q + 1] * k;
      if (r) { var dx = x - r.px, dy = y - r.py; x = r.px + dx * r.c - dy * r.s; y = r.py + dx * r.s + dy * r.c; }
      if (!cut && m && q + 2 < n && Math.abs(x - buf[m - 2]) + Math.abs(y - buf[m - 1]) < tol) continue;
      buf[m++] = x; buf[m++] = y;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    if (!cut) n = m;
    if (maxX < -w || minX > W + w || maxY < -w || minY > H + w) continue;
    if (minSize && maxX - minX < minSize && maxY - minY < minSize) continue;
    for (var p = 0; p + 3 < n; p += 2) {
      if (cut && (offTile(src[p], src[p + 2], extent) || offTile(src[p + 1], src[p + 3], extent))) continue;
      ctx.drawLine(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]);
    }
    if (disc) for (var v = 0; v < n; v += 2) ctx.fillCircle(buf[v], buf[v + 1], hw);
  }
}

// drawLine keeps butt ends (its old look) only while the cap is butt.
function roundJoins(ctx, on) {
  ctx.setLineCap(on ? 'round' : 'butt');
  ctx.setLineJoin(on ? 'round' : 'miter');
}

function overlaps(boxes, b) {
  for (var i = 0; i < boxes.length; i++) {
    var o = boxes[i];
    if (b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h) return true;
  }
  return false;
}

// Horizontal label on a white plate (fillTextRotated does not rotate).
function placeLabel(ctx, env, o, text, cx, cy, size, bold, nudge) {
  ctx.setFont(size, bold ? 'bold' : undefined);
  var m = ctx.measureText(text), pad = px(3);
  var b = { x: Math.round(cx - m.width / 2) - pad, y: Math.round(cy - size / 2) - pad, w: m.width + pad * 2, h: size + pad * 2 };
  // A place or water name at the side edge slides inward; a street name is
  // skipped (it would leave its street).
  if (nudge && b.x < o.left + 4) b.x = o.left + 4;
  if (nudge && b.x + b.w > o.right - 4) b.x = o.right - 4 - b.w;
  if (b.x < o.left + 4 || b.x + b.w > o.right - 4 || b.y < o.top + 4 || b.y + b.h > o.bottom - 4) return false;
  if (overlaps(o.boxes, b)) return false;
  o.boxes.push(b);
  setColor(ctx, BG);
  ctx.fillRect(b.x, b.y, b.w, b.h);
  setColor(ctx, INK);
  ctx.fillText(text, b.x + pad, b.y + pad);
  return true;
}

// row (zoom 11..20) at a fractional zoom: geometric between whole zooms,
// extended past the ends by the end segment's growth.
function roadDp(row, z) {
  var u = z - 11, n = row.length - 1;
  if (u <= 0) return row[0] * Math.pow(row[1] / row[0], u);
  if (u >= n) return row[n] * Math.pow(row[n] / row[n - 1], u - n);
  var a = Math.floor(u), f = u - a;
  return row[a] * Math.pow(row[a + 1] / row[a], f);
}

// Class c's px widths at zoom z: fill (the inside) and out (the inside plus
// an outline each side). E-ink outlines are 2-2.5x as heavy (a 1 px rule
// fades on the panel).
function roadWidths(c, z, rank) {
  var side = Math.max(1, Math.round(roadDp(rank >= 6 ? ROAD_CASE.major : ROAD_CASE.minor, z) * _s * (_pal === COLOR ? 1 : rank >= 6 ? 2.5 : 2)));
  var f = Math.round(roadDp(ROAD_FILL[c] || ROAD_FILL.service, z) * _s);
  return { fill: f, out: Math.max(1, f) + 2 * side };
}

// Road hierarchy, one width curve per class (ROAD_FILL, ROAD_CASE): every
// road an outline under a fill, drawn as all outlines then all fills, lower
// classes first, so crossings join. LCD: light side streets (white, a pale
// outline), warm arterials with a darker warm outline. E-ink: white roads
// with black outlines from tertiary up; side and service streets one line
// that darkens from gray to ink (outlined from detail zoom 17); paths
// dotted. A road under 2 px inside is one line of its outline's color,
// lightened a little. A class fades in from the land over ROAD_FADE zooms
// from ROAD_MINZ.
function drawRoads(ctx, env, tiles, z, zd) {
  var lcd = _pal === COLOR, roads = [], W = {};
  var minorInk = mixHex(MINOR_LIGHT, INK, Math.max(0, Math.min(1, (z - 13) / 2)));
  forFeatures(tiles, 'transportation', function (t, l, f, e) {
    var c = prop(l, 'class', f), rank = ROAD_RANK[c];
    if (l.type[f] !== 2 || rank == null || z < ROAD_MINZ[c] || prop(l, 'brunnel', f) === 'tunnel') return;
    // Sidewalks are mapped as separate ways in dense cities; on a 600px
    // screen they turn every street into a double line.
    // Steps and platforms are short stubs that read as stray marks.
    var sc = prop(l, 'subclass', f);
    if (c === 'path' && (sc === 'footway' || sc === 'pedestrian' || sc === 'steps' || sc === 'platform')) return;
    var s = W[c] || (W[c] = roadStyle(c, rank, z, zd, lcd, minorInk));
    roads.push({ t: t, l: l, f: f, e: e, rank: rank, s: s });
  });
  roads.sort(function (a, b) { return a.rank - b.rank; });
  pmark('roadSel');
  for (var i = 0; i < roads.length; i++) {
    var r = roads[i], st = r.s;
    setColor(ctx, st.line);
    if (st.dash) {
      if (ctx.setLineDash) ctx.setLineDash([px(2), px(4)]);
      var fast = _fast;
      if (fast) { _fast = false; roundJoins(ctx, false); }
      strokeRings(ctx, env, r.t, r.l, r.f, r.e, st.out);
      if (fast) { _fast = true; roundJoins(ctx, true); }
      if (ctx.setLineDash) ctx.setLineDash([]);
    } else strokeRings(ctx, env, r.t, r.l, r.f, r.e, st.out);
    if (_P) pmark('case' + r.rank);
  }
  for (var j = 0; j < roads.length; j++) {
    var q = roads[j];
    if (!q.s.fill) continue;
    setColor(ctx, q.s.fillC);
    strokeRings(ctx, env, q.t, q.l, q.f, q.e, q.s.fill);
    if (_P) pmark('fill' + q.rank);
  }
}

// {line, out, fill, fillC, dash} for class c at zoom z (detail zd).
function roadStyle(c, rank, z, zd, lcd, minorInk) {
  if (rank <= 1) return { line: lcd ? '#A39A88' : INK, out: px(2), fill: 0, dash: true };
  if (rank === 3) return { line: lcd ? '#A8A29A' : INK, out: px(lcd ? 1 : 2), fill: 0 };
  var s = roadWidths(c, z, rank), fade = Math.max(0, Math.min(1, (z - ROAD_MINZ[c]) / ROAD_FADE));
  if (lcd) {
    var pal = ROAD_LCD[c] || ROAD_LCD.service;
    s.fillC = mixHex(LCD_LAND, pal[0], fade); s.line = mixHex(LCD_LAND, pal[1], fade);
    if (s.fill < 2) { s.line = mixHex(s.line, '#FFFFFE', s.fill / s.out * 0.6); s.fill = 0; }
  } else if (rank >= 5 || zd >= 17) {
    s.fillC = rank >= 7 ? _pal.major : rank === 6 ? _pal.arterial : BG; s.line = INK;
  } else {
    s.line = rank === 2 ? EDGE : minorInk;
    s.out = Math.max(1, Math.round(s.out * 0.35)); s.fill = 0;
  }
  return s;
}

function drawLabels(ctx, env, tiles, z, zd, o) {
  var scale = zlerp(ZOOM_SCALE, z), close = z >= 17, closeD = zd >= 17;
  forFeatures(tiles, 'place', function (t, l, f, e) {
    var name = prop(l, 'name', f);
    if (!name) return;
    // A city's name in the middle of a street map is noise.
    var pc = prop(l, 'class', f);
    if (zd >= 15 && (pc === 'city' || pc === 'town' || pc === 'state' || pc === 'country' || pc === 'continent')) return;
    var p = firstPoint(t, l, f, e);
    placeLabel(ctx, env, o, name, p[0], p[1], px(close ? 20 : 18), true, true);
  });
  forFeatures(tiles, 'water_name', function (t, l, f, e) {
    var name = prop(l, 'name', f);
    if (!name || l.type[f] !== 1) return;
    var p = firstPoint(t, l, f, e);
    placeLabel(ctx, env, o, name, p[0], p[1], px(18), true, true);
  });
  // Mid zoom: a handful of landmarks before the street names take the room.
  if (!closeD && zd >= 15) drawLandmarks(ctx, env, tiles, zd, o);
  // Street names: on the longest on-screen segment, arterials first.
  var minRank = zget(MIN_NAME_RANK, zd), names = [], seen = {};
  forFeatures(tiles, 'transportation_name', function (t, l, f, e) {
    var rank = ROAD_RANK[prop(l, 'class', f)], name = prop(l, 'name', f);
    if (!name || rank == null || rank < minRank) return;
    var best = null, bestLen = 0;
    for (var ri = l.rings[f]; ri < l.rings[f + 1]; ri++) {
      var r = screenRing(t, ringOf(l, ri), e);
      for (var p = 0; p + 3 < r.length; p += 2) {
        var mx = (r[p] + r[p + 2]) / 2, my = (r[p + 1] + r[p + 3]) / 2;
        if (mx < o.left || mx > o.right || my < o.top || my > o.bottom) continue;
        var dx = r[p + 2] - r[p], dy = r[p + 3] - r[p + 1], len = Math.sqrt(dx * dx + dy * dy);
        if (len > bestLen) { bestLen = len; best = [mx, my]; }
      }
    }
    if (best && bestLen >= 60 * scale * _s) names.push({ name: name, rank: rank, len: bestLen, at: best });
  });
  names.sort(function (a, b) { return b.rank - a.rank || b.len - a.len; });
  for (var n = 0; n < names.length; n++) {
    var nm = names[n];
    if ((seen[nm.name] || 0) >= (closeD ? 2 : 1)) continue;
    if (placeLabel(ctx, env, o, nm.name, nm.at[0], nm.at[1], px(close ? 16 : 14), false)) {
      seen[nm.name] = (seen[nm.name] || 0) + 1;
    }
  }
  if (closeD) drawPois(ctx, env, tiles, zd, o);
}

// Landmarks at detail zoom 15-16 (tiles keep only these POIs below 17, see
// lib/_maptiles.js): stations, campuses, hospitals, stadiums, zoos, parks,
// best rank first, a few per screen, symbol + name, collision-checked.
// Big parks come from the park layer: named polygons by size.
var LANDMARK_SYMBOL = { railway: '🚆', college: '🎓', hospital: '✚', stadium: '🏟', zoo: '🦁', park: '🌳' };
function drawLandmarks(ctx, env, tiles, zd, o) {
  var list = [], seen = {};
  forFeatures(tiles, 'poi', function (t, l, f, e) {
    var pc = prop(l, 'class', f), name = prop(l, 'name', f), rank = prop(l, 'rank', f);
    if (!name || !LANDMARK_SYMBOL[pc]) return;
    list.push({ t: t, l: l, f: f, e: e, name: name, pc: pc, rank: rank == null ? 1e9 : rank });
  });
  // Big parks: a named park polygon at least a fifth of a screen across, by
  // size (bigger first), between the ranked POIs.
  var big = Math.min(o.right - o.left, o.bottom - o.top) / 5;
  forFeatures(tiles, 'park', function (t, l, f, e) {
    var name = prop(l, 'name', f);
    if (!name || l.type[f] !== 3) return;
    var k = t.size / e, bw = (l.box[f * 4 + 2] - l.box[f * 4]) * k, bh = (l.box[f * 4 + 3] - l.box[f * 4 + 1]) * k;
    if (Math.min(bw, bh) < big) return;
    var cx = t.ox + (l.box[f * 4] + l.box[f * 4 + 2]) / 2 * k, cy = t.oy + (l.box[f * 4 + 1] + l.box[f * 4 + 3]) / 2 * k;
    list.push({ at: _rot ? turn(cx, cy) : [cx, cy], name: name, pc: 'park', rank: 3 - Math.min(2, bw * bh / (big * big * 25)) });
  });
  list.sort(function (a, b) { return a.rank - b.rank; });
  var max = zd >= 16 ? 10 : 6, n = 0;
  var sym = px(18), size = px(14), pad = px(3), edge = px(2);
  for (var k = 0; k < list.length && n < max; k++) {
    var pk = list[k];
    if (seen[pk.name]) continue;
    var pp = pk.at || firstPoint(pk.t, pk.l, pk.f, pk.e), x = Math.round(pp[0]), y = Math.round(pp[1]);
    ctx.setFont(size, 'bold');
    var tw = ctx.measureText(pk.name).width;
    var b = { x: x - sym / 2 - edge, y: y - sym / 2 - edge, w: sym + edge * 2 + tw + pad * 2, h: sym + edge * 2 };
    if (b.x < o.left + 4 || b.x + b.w > o.right - 4 || b.y < o.top + 4 || b.y + b.h > o.bottom - 4) continue;
    if (overlaps(o.boxes, b)) continue;
    o.boxes.push(b);
    seen[pk.name] = 1; n++;
    setColor(ctx, BG);
    ctx.fillRect(b.x, b.y, b.w, b.h);
    setColor(ctx, INK);
    ctx.setFont(sym);
    var g = LANDMARK_SYMBOL[pk.pc];
    ctx.fillText(g, x - Math.round(ctx.measureText(g).width / 2), y - sym / 2);
    ctx.setFont(size, 'bold');
    ctx.fillText(pk.name, b.x + sym + edge * 2 + pad, y - Math.round(size / 2));
  }
}

// Symbol at the point, name to its right; the pair collides as one box.
// Past the label budget (or when the name doesn't fit) the symbol alone is
// still placed, so at z19+ every cafe on the block shows.
function drawPois(ctx, env, tiles, z, o) {
  var maxRank = zget(POI_RANK, z), maxN = zget(POI_MAX, z), pois = [];
  forFeatures(tiles, 'poi', function (t, l, f, e) {
    var pc = prop(l, 'class', f), name = prop(l, 'name', f), rank = prop(l, 'rank', f);
    if (!name || POI_SKIP[pc] || rank == null || rank > maxRank) return;
    pois.push({ t: t, l: l, f: f, e: e, name: name, pc: pc, rank: rank });
  });
  pois.sort(function (a, b) { return a.rank - b.rank; });
  var sym = px(18), size = px(14), pad = px(3), edge = px(2);
  for (var k = 0; k < pois.length; k++) {
    var pk = pois[k], pp = firstPoint(pk.t, pk.l, pk.f, pk.e);
    var x = Math.round(pp[0]), y = Math.round(pp[1]);
    var icon = { x: x - sym / 2 - edge, y: y - sym / 2 - edge, w: sym + edge * 2, h: sym + edge * 2 };
    if (icon.x < o.left + 4 || icon.x + icon.w > o.right - 4 || icon.y < o.top + 4 || icon.y + icon.h > o.bottom - 4) continue;
    if (overlaps(o.boxes, icon)) continue;
    var label = null;
    if (k < maxN) {
      ctx.setFont(size);
      var tw = ctx.measureText(pk.name).width;
      var b = { x: icon.x, y: y - size / 2 - pad, w: icon.w + tw + pad * 2, h: size + pad * 2 };
      if (b.x + b.w <= o.right - 4 && !overlaps(o.boxes, b)) label = b;
    }
    var box = label || icon;
    o.boxes.push(box);
    setColor(ctx, BG);
    ctx.fillRect(box.x, box.y, box.w, box.h);
    setColor(ctx, INK);
    ctx.setFont(sym);
    var g = POI_SYMBOL[pk.pc] || '•';
    ctx.fillText(g, x - Math.round(ctx.measureText(g).width / 2), y - sym / 2);
    if (label) { ctx.setFont(size); ctx.fillText(pk.name, icon.x + icon.w + pad, label.y + pad); }
  }
}

// ---- label candidates (the map's label layer) ------------------------------
// collect(env, tiles, o) -> candidates for a label layout done by the caller
// in screen space, kept stable across zooms, instead of labels drawn into the
// texture. Points are unturned texture px (the caller applies o.rot). Each:
// {key, kind, text, sym, x, y, size, bold, prio, sticky, alts, symOnly}.
// prio: lower places first. sticky: this zoom's thresholds leave it out, so
// it is kept only if it is already shown (a label shown at z stays at z+1).
// Streets carry alts, on-tile segment midpoints [x, y, len], longest first,
// so a layout can keep a name where it was.
// Text sizes do not change with zoom: a label keeps its size through a pinch.
var LABEL_SIZE = { place: 18, water: 18, street: 15, landmark: 14, poi: 14, sym: 18 };
function labelSizes(scale) {
  _s = scale > 1 ? scale : 1;
  var out = {};
  for (var k in LABEL_SIZE) out[k] = px(LABEL_SIZE[k]);
  out.pad = px(3); out.edge = px(2);
  return out;
}
function rawPoint(t, l, i, extent) {
  var k = t.size / extent, q = l.at[l.rings[i]];
  return [t.ox + l.pts[q] * k, t.oy + l.pts[q + 1] * k];
}
function collect(env, tiles, o) {
  var z = o.zoom, zd = o.detailZoom != null ? o.detailZoom : z;
  var W = o.w, H = o.h, out = [], byKey = {}, S = labelSizes(o.scale);
  _rot = null;
  for (var ti = 0; ti < tiles.length; ti++) {
    var tt = tiles[ti], kk = 4096 / tt.size;
    tt.view = { x0: -tt.ox * kk, y0: -tt.oy * kk, x1: (W - tt.ox) * kk, y1: (H - tt.oy) * kk };
  }
  function add(c) {
    var prev = byKey[c.key];
    if (prev) {
      // The same name from two tiles (a street crossing a tile edge): one
      // label, every segment a place it may sit.
      if (c.alts && prev.alts) prev.alts = prev.alts.concat(c.alts);
      if (prev.sticky && !c.sticky) { prev.sticky = false; prev.prio = Math.min(prev.prio, c.prio); }
      return;
    }
    byKey[c.key] = c; out.push(c);
  }
  forFeatures(tiles, 'place', function (t, l, f, e) {
    var name = prop(l, 'name', f);
    if (!name) return;
    var pc = prop(l, 'class', f), p = rawPoint(t, l, f, e), rank = prop(l, 'rank', f);
    // A city's name in the middle of a street map is noise: from detail 15
    // none is added (one already shown stays).
    var big = pc === 'city' || pc === 'town' || pc === 'state' || pc === 'country' || pc === 'continent';
    add({ key: 'pl:' + name, kind: 'place', text: name, x: p[0], y: p[1], size: S.place, bold: true,
          prio: rank == null ? 50 : rank, sticky: zd >= 15 && big });
  });
  forFeatures(tiles, 'water_name', function (t, l, f, e) {
    var name = prop(l, 'name', f);
    if (!name || l.type[f] !== 1) return;
    var p = rawPoint(t, l, f, e);
    add({ key: 'wa:' + name, kind: 'water', text: name, x: p[0], y: p[1], size: S.water, bold: true, prio: 1000 });
  });
  // Landmarks from detail 15 on (stations, campuses, hospitals, stadiums,
  // zoos; big named parks from the park layer): a few at 15, more at 16, as
  // many as fit from 17 on.
  if (zd >= 15) {
    var lm = [];
    forFeatures(tiles, 'poi', function (t, l, f, e) {
      var pc = prop(l, 'class', f), name = prop(l, 'name', f), rank = prop(l, 'rank', f);
      if (!name || !LANDMARK_SYMBOL[pc]) return;
      var p = rawPoint(t, l, f, e);
      lm.push({ name: name, pc: pc, x: p[0], y: p[1], rank: rank == null ? 1e9 : rank });
    });
    var bigPark = Math.min(W, H) / 5;
    forFeatures(tiles, 'park', function (t, l, f, e) {
      var name = prop(l, 'name', f);
      if (!name || l.type[f] !== 3) return;
      var k = t.size / e, bw = (l.box[f * 4 + 2] - l.box[f * 4]) * k, bh = (l.box[f * 4 + 3] - l.box[f * 4 + 1]) * k;
      if (Math.min(bw, bh) < bigPark) return;
      lm.push({ name: name, pc: 'park', x: t.ox + (l.box[f * 4] + l.box[f * 4 + 2]) / 2 * k,
                y: t.oy + (l.box[f * 4 + 1] + l.box[f * 4 + 3]) / 2 * k,
                rank: 3 - Math.min(2, bw * bh / (bigPark * bigPark * 25)) });
    });
    lm.sort(function (a, b) { return a.rank - b.rank; });
    var maxL = zd >= 17 ? 1e9 : zd >= 16 ? 10 : 6, nl = 0;
    for (var li = 0; li < lm.length; li++) {
      var q = lm[li];
      if (byKey['lm:' + q.name]) continue;
      add({ key: 'lm:' + q.name, kind: 'landmark', text: q.name, sym: LANDMARK_SYMBOL[q.pc], x: q.x, y: q.y,
            size: S.landmark, bold: true, prio: 2000 + li, sticky: nl++ >= maxL });
    }
  }
  // Street names: every on-texture segment long enough to hold one,
  // arterials first.
  var scale = zlerp(ZOOM_SCALE, z), minRank = zget(MIN_NAME_RANK, zd), minLen = 60 * scale * _s;
  forFeatures(tiles, 'transportation_name', function (t, l, f, e) {
    var rank = ROAD_RANK[prop(l, 'class', f)], name = prop(l, 'name', f);
    if (!name || rank == null) return;
    var k = t.size / e, alts = [];
    for (var ri = l.rings[f]; ri < l.rings[f + 1]; ri++) {
      var src = ringOf(l, ri);
      for (var p = 0; p + 3 < src.length; p += 2) {
        var x0 = t.ox + src[p] * k, y0 = t.oy + src[p + 1] * k, x1 = t.ox + src[p + 2] * k, y1 = t.oy + src[p + 3] * k;
        var mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
        if (mx < 0 || mx > W || my < 0 || my > H) continue;
        var dx = x1 - x0, dy = y1 - y0, len = Math.sqrt(dx * dx + dy * dy);
        if (len >= minLen) alts.push([mx, my, len]);
      }
    }
    if (!alts.length) return;
    alts.sort(function (a, b) { return b[2] - a[2]; });
    if (alts.length > 8) alts.length = 8;
    add({ key: 'st:' + name, kind: 'street', text: name, x: alts[0][0], y: alts[0][1], alts: alts,
          size: S.street, bold: false, prio: 3000 + (10 - rank) * 100, sticky: rank < minRank });
  });
  // POIs from detail 17: symbol and name, or the symbol alone where the
  // name does not fit or past the name budget (the layout decides).
  if (zd >= 17) {
    var maxRank = zget(POI_RANK, zd), maxN = zget(POI_MAX, zd), pois = [];
    forFeatures(tiles, 'poi', function (t, l, f, e) {
      var pc = prop(l, 'class', f), name = prop(l, 'name', f), rank = prop(l, 'rank', f);
      if (!name || POI_SKIP[pc] || rank == null) return;
      var p = rawPoint(t, l, f, e);
      pois.push({ name: name, pc: pc, rank: rank, x: p[0], y: p[1] });
    });
    pois.sort(function (a, b) { return a.rank - b.rank; });
    for (var pi = 0; pi < pois.length; pi++) {
      var pq = pois[pi];
      if (byKey['lm:' + pq.name]) continue;
      add({ key: 'po:' + pq.name, kind: 'poi', text: pq.name, sym: POI_SYMBOL[pq.pc] || '•', x: pq.x, y: pq.y,
            size: S.poi, bold: false, prio: 5000 + pi, sticky: pq.rank > maxRank, symOnly: pi >= maxN });
    }
  }
  return out;
}

function draw(ctx, env, tiles, o) {
  var z = o.zoom, zd = o.detailZoom != null ? o.detailZoom : z;
  _color = null;   // the caller drew in its own colors
  env = { w: o.w || env.w, h: o.h || env.h };   // only the canvas size is read
  o.boxes = o.boxes || [];
  o.top = o.top || 0;
  o.bottom = o.bottom || env.h;
  o.left = o.left || 0;
  o.right = o.right || env.w;
  var cv = o.cull || { x0: 0, y0: 0, x1: env.w, y1: env.h };
  _s = o.scale > 1 ? o.scale : 1;
  _pal = o.color ? COLOR : GRAY;
  _rot = o.rot ? { c: Math.cos(-o.rot), s: Math.sin(-o.rot), px: o.px, py: o.py } : null;
  // The view in 4096-unit tile space, with a margin for road casings. Turned,
  // what lands on screen is the disc around the pivot that covers it.
  var R = _rot ? Math.sqrt(Math.pow(Math.max(o.px - cv.x0, cv.x1 - o.px), 2) + Math.pow(Math.max(o.py - cv.y0, cv.y1 - o.py), 2)) : 0;
  for (var i = 0; i < tiles.length; i++) {
    var t = tiles[i], k = 4096 / t.size, m = 24 * _s * k;
    t.view = _rot
      ? { x0: (o.px - R - t.ox) * k - m, y0: (o.py - R - t.oy) * k - m, x1: (o.px + R - t.ox) * k + m, y1: (o.py + R - t.oy) * k + m }
      : { x0: (cv.x0 - t.ox) * k - m, y0: (cv.y0 - t.oy) * k - m, x1: (cv.x1 - t.ox) * k + m, y1: (cv.y1 - t.oy) * k + m };
  }
  // Area fills stay aliased: AA leaves light seams where blocks touch.
  var aa = function (on) { if (ctx.setAntialias) ctx.setAntialias(on); };
  // o.prof {phase: ms}: where a paint goes (the map's PROFILE switch).
  _P = o.prof || null; _pt = Date.now();
  var mark = pmark;
  aa(false);
  // 'historic' parks are heritage districts (whole neighborhoods), not green space.
  forFeatures(tiles, 'park', function (t, l, f, e) {
    if (prop(l, 'class', f) !== 'historic') fillArea(ctx, env, t, l, f, e, _pal.park);
  });
  forFeatures(tiles, 'landcover', function (t, l, f, e) {
    var c = prop(l, 'class', f);
    if (c === 'grass' || c === 'wood') fillArea(ctx, env, t, l, f, e, _pal.park);
  });
  mark('green');
  if (zd >= 16) {
    // Houses under 3 dp go in as their box (same pixels within a px or two).
    var bLod = 3 * _s;
    forFeatures(tiles, 'building', function (t, l, f, e) { fillArea(ctx, env, t, l, f, e, BLOCK, bLod); });
    mark('bldFill');
    // Outlines, or touching buildings melt into one gray block (the fill
    // alone barely survives the panel's dithering). Mid gray at z16 where a
    // block holds dozens of them, ink from z17 where each house reads alone.
    // A dense screen shows detail 16 at zoom 15, where a house is a few
    // dp across: fills only there (the outlines were half the paint and only
    // turned the blocks gray). From 17 a building under ~8 dp gets none
    // either (per ring: one feature is often a block of merged houses).
    if (zd >= 17 || _s < 2) {
      setColor(ctx, zd >= 17 ? INK : EDGE);
      var minB = _s >= 2 ? 8 * _s : 0;
      forFeatures(tiles, 'building', function (t, l, f, e) { strokeRings(ctx, env, t, l, f, e, px(1), true, minB); });
    }
    mark('bldEdge');
  }
  // Edges that cross the pixel grid get AA (16 gray levels on the panel).
  aa(true);
  // Water outlines and roads: one round-joined stroke per ring.
  _fast = !!(ctx.strokePolyline && ctx.strokePolyline.length >= 7 && ctx.setLineCap && ctx.setLineJoin);
  if (_fast) roundJoins(ctx, true);
  forFeatures(tiles, 'water', function (t, l, f, e) {
    fillArea(ctx, env, t, l, f, e, _pal.water);
    setColor(ctx, _pal.shore);
    strokeRings(ctx, env, t, l, f, e, px(2), true);
  });
  mark('water');
  drawRoads(ctx, env, tiles, z, zd);
  if (_fast) { roundJoins(ctx, false); _fast = false; }
  mark('roads');
  if (o.labels !== false) { drawLabels(ctx, env, tiles, z, zd, o); mark('labels'); }
  _P = null;
}

module.exports = { draw: draw, collect: collect, labelSizes: labelSizes };
