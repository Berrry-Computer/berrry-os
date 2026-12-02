// Map renderer comparison: OpenMapTiles-schema vector tiles drawn with ctx.
//
// Reads data/mapcompare/<scene>.json: { zoom, tiles: [{ox, oy, size, layers}] }
// where layers are {features: [{type, props, rings}]} (lib/_mvt.js's shape
// before it packed layers) and ox/oy/size place the tile on screen.
// The fixture is built off-device (fetch + gunzip + decode); a real map
// needs a binary fetch first. params: scene street|city, style toner|casing|lines.

var STYLES = {
  // Stamen Toner-like: black water, black roads, white land.
  toner:  { bg: '#FFFFFF', water: '#000000', waterLine: null, park: '#D8D8D8', building: '#BBBBBB',
            road: '#000000', casing: null, label: '#000000', halo: '#FFFFFF', waterLabel: '#FFFFFF' },
  // Road atlas: white roads with black casings, gray water and parks.
  casing: { bg: '#FFFFFF', water: '#B8B8B8', waterLine: '#000000', park: '#E4E4E4', building: '#D0D0D0',
            road: '#FFFFFF', casing: '#000000', label: '#000000', halo: '#FFFFFF', waterLabel: '#000000' },
  // Today's Map app: thin black lines, water outlined, no fills.
  lines:  { bg: '#FFFFFF', water: null, waterLine: '#000000', park: null, building: null,
            road: '#000000', casing: null, label: '#000000', halo: '#FFFFFF', waterLabel: '#000000' },
};

// px at the street scene (z17 at 2x); the city scene scales these down.
var ROAD_W = { motorway: 12, trunk: 10, primary: 10, secondary: 8, tertiary: 7, minor: 6,
               service: 4, track: 3, path: 2, rail: 2, transit: 2 };
var ROAD_RANK = { path: 0, track: 1, service: 2, rail: 3, transit: 3, minor: 4, tertiary: 5,
                  secondary: 6, primary: 7, trunk: 8, motorway: 9 };

function px(t, v) { return v * t.size / 4096; }

function forFeatures(data, layer, fn) {
  for (var i = 0; i < data.tiles.length; i++) {
    var t = data.tiles[i], l = t.layers[layer];
    if (!l) continue;
    for (var j = 0; j < l.features.length; j++) fn(t, l.features[j], l.extent || 4096);
  }
}

function screenRing(t, ring, extent) {
  var k = t.size / extent, out = new Array(ring.length);
  for (var i = 0; i < ring.length; i += 2) { out[i] = t.ox + ring[i] * k; out[i + 1] = t.oy + ring[i + 1] * k; }
  return out;
}

function ringArea(r) {
  var a = 0;
  for (var i = 0; i + 3 < r.length; i += 2) a += r[i] * r[i + 3] - r[i + 2] * r[i + 1];
  return a / 2;
}

// Outer rings fill with `color`; holes (negative area) punch back to `bg`.
function fillArea(ctx, t, f, extent, color, bg) {
  for (var i = 0; i < f.rings.length; i++) {
    var r = screenRing(t, f.rings[i], extent);
    if (r.length < 6) continue;
    ctx.setColor(ringArea(r) > 0 ? color : bg);
    ctx.fillPolygon(r);
  }
}

// cut: polygons are clipped at the tile buffer, so their outlines run along
// it; skip segments that lie outside or on the tile edge.
function strokeRings(ctx, t, f, extent, color, w, cut) {
  ctx.setColor(color);
  ctx.setLineWidth(w);
  for (var i = 0; i < f.rings.length; i++) {
    var src = f.rings[i], r = screenRing(t, src, extent);
    for (var p = 0; p + 3 < r.length; p += 2) {
      if (cut && offTile(src[p], src[p + 2], extent) || cut && offTile(src[p + 1], src[p + 3], extent)) continue;
      ctx.drawLine(r[p], r[p + 1], r[p + 2], r[p + 3]);
    }
    // Round joins: thick segments otherwise leave notches at every vertex.
    if (w >= 4) for (var q = 0; q < r.length; q += 2) ctx.fillCircle(r[q], r[q + 1], w / 2);
  }
}

function offTile(a, b, extent) {
  return (a <= 0 && b <= 0) || (a >= extent && b >= extent);
}

function overlaps(boxes, b) {
  for (var i = 0; i < boxes.length; i++) {
    var o = boxes[i];
    if (b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h) return true;
  }
  return false;
}

function placeLabel(ctx, env, boxes, text, cx, cy, size, bold, st, color, noHalo) {
  ctx.setFont(size, bold ? 'bold' : undefined);
  var m = ctx.measureText(text), pad = 3;
  var b = { x: Math.round(cx - m.width / 2) - pad, y: Math.round(cy - size / 2) - pad, w: m.width + pad * 2, h: size + pad * 2 };
  if (b.x < 4 || b.y < 4 || b.x + b.w > env.w - 4 || b.y + b.h > env.h - 24) return false;
  if (overlaps(boxes, b)) return false;
  boxes.push(b);
  if (st.halo && !noHalo) { ctx.setColor(st.halo); ctx.fillRect(b.x, b.y, b.w, b.h); }
  ctx.setColor(color);
  ctx.fillText(text, b.x + pad, b.y + pad);
  return true;
}

function drawMap(ctx, env, data, st, scale) {
  ctx.clear(st.bg);
  var street = scale === 1;

  if (st.park) forFeatures(data, 'park', function (t, f, e) { fillArea(ctx, t, f, e, st.park, st.bg); });
  if (st.park) forFeatures(data, 'landcover', function (t, f, e) {
    if (f.props['class'] === 'grass' || f.props['class'] === 'wood') fillArea(ctx, t, f, e, st.park, st.bg);
  });
  forFeatures(data, 'water', function (t, f, e) {
    if (st.water) fillArea(ctx, t, f, e, st.water, st.bg);
    if (st.waterLine) strokeRings(ctx, t, f, e, st.waterLine, 2, true);
  });
  if (street && st.building) forFeatures(data, 'building', function (t, f, e) { fillArea(ctx, t, f, e, st.building, st.bg); });

  // Roads, lowest rank first so arterials sit on top; casings under fills.
  var roads = [];
  forFeatures(data, 'transportation', function (t, f, e) {
    var c = f.props['class'];
    if (f.type !== 2 || ROAD_W[c] == null || f.props.brunnel === 'tunnel') return;
    if (c === 'path' && (f.props.subclass === 'footway' || f.props.subclass === 'pedestrian')) return;
    if (!street && ROAD_RANK[c] < 5) return;
    roads.push({ t: t, f: f, e: e, c: c });
  });
  roads.sort(function (a, b) { return ROAD_RANK[a.c] - ROAD_RANK[b.c]; });
  function roadW(c) { return Math.max(2, Math.round(ROAD_W[c] * scale)); }
  if (st.casing) {
    for (var i = 0; i < roads.length; i++) {
      var r = roads[i];
      if (ROAD_RANK[r.c] >= 4) strokeRings(ctx, r.t, r.f, r.e, st.casing, roadW(r.c) + 4);
    }
  }
  for (var j = 0; j < roads.length; j++) {
    var q = roads[j], w = st === STYLES.lines ? (ROAD_RANK[q.c] >= 6 ? 3 : 2) : roadW(q.c);
    var col = st.casing && ROAD_RANK[q.c] < 4 ? st.casing : st.road;
    if (q.c === 'path' || q.c === 'rail') col = '#000000';
    strokeRings(ctx, q.t, q.f, q.e, col, ROAD_RANK[q.c] < 4 && st.casing ? 2 : w);
  }

  // Labels: places, then water, then streets (horizontal on a white plate:
  // fillTextRotated does not rotate), then POIs at street scale.
  var boxes = [];
  forFeatures(data, 'place', function (t, f, e) {
    if (!f.props.name) return;
    var p = screenRing(t, f.rings[0], e);
    placeLabel(ctx, env, boxes, f.props.name, p[0], p[1], street ? 20 : 18, true, st, st.label);
  });
  forFeatures(data, 'water_name', function (t, f, e) {
    if (!f.props.name) return;
    var p = screenRing(t, f.rings[0], e);
    placeLabel(ctx, env, boxes, f.props.name, p[0], p[1], 18, true, st, st.water ? st.waterLabel : st.label, !!st.water);
  });
  var names = [], seen = {};
  forFeatures(data, 'transportation_name', function (t, f, e) {
    if (!f.props.name || ROAD_RANK[f.props['class']] == null) return;
    // Longest on-screen segment carries the label.
    var best = null, bestLen = 0;
    for (var ri = 0; ri < f.rings.length; ri++) {
      var r = screenRing(t, f.rings[ri], e);
      for (var p = 0; p + 3 < r.length; p += 2) {
        var dx = r[p + 2] - r[p], dy = r[p + 3] - r[p + 1], len = Math.sqrt(dx * dx + dy * dy);
        if (len > bestLen) { bestLen = len; best = [(r[p] + r[p + 2]) / 2, (r[p + 1] + r[p + 3]) / 2]; }
      }
    }
    if (best) names.push({ name: f.props.name, rank: ROAD_RANK[f.props['class']], len: bestLen, at: best });
  });
  names.sort(function (a, b) { return b.rank - a.rank || b.len - a.len; });
  for (var n = 0; n < names.length; n++) {
    var nm = names[n];
    if (seen[nm.name] >= (street ? 2 : 1) || nm.len < 60 * scale || (!street && nm.rank < 6)) continue;
    if (placeLabel(ctx, env, boxes, nm.name, nm.at[0], nm.at[1], street ? 16 : 14, false, st, st.label)) {
      seen[nm.name] = (seen[nm.name] || 0) + 1;
    }
  }
  if (street) {
    var pois = [];
    forFeatures(data, 'poi', function (t, f, e) {
      if (f.props.name && f.props.rank != null && f.props.rank <= 20) pois.push({ t: t, f: f, e: e });
    });
    pois.sort(function (a, b) { return a.f.props.rank - b.f.props.rank; });
    for (var k = 0; k < pois.length && k < 40; k++) {
      var pp = screenRing(pois[k].t, pois[k].f.rings[0], pois[k].e);
      if (placeLabel(ctx, env, boxes, pois[k].f.props.name, pp[0], pp[1] - 14, 14, false, st, st.label)) {
        ctx.setColor('#000000');
        ctx.fillCircle(pp[0], pp[1], 5);
      }
    }
  }

  // Attribution, required by ODbL/OpenMapTiles.
  ctx.setFont(14);
  var at = '© OpenStreetMap · OpenMapTiles';
  var aw = ctx.measureText(at).width;
  ctx.setColor('#FFFFFF');
  ctx.fillRect(env.w - aw - 12, env.h - 22, aw + 12, 22);
  ctx.setColor('#000000');
  ctx.fillText(at, env.w - aw - 6, env.h - 19);
}

module.exports = {
  render(ctx, env) {
    var p = env.params || {};
    var scene = p.scene || 'street';
    var st = STYLES[p.style] || STYLES.toner;
    var t0 = Date.now();
    var raw = env.fs.read('mapcompare/' + scene + '.json');
    if (!raw) { ctx.clear('#FFFFFF'); ctx.setColor('#000000'); ctx.setFont(FONT.body); ctx.fillText('no data/mapcompare/' + scene + '.json', PAD, PAD); return; }
    var data = JSON.parse(raw);
    var t1 = Date.now();
    drawMap(ctx, env, data, st, scene === 'street' ? 1 : 0.45);
    env.log('mapcompare ' + scene + '/' + (p.style || 'toner') + ' parse ' + (t1 - t0) + 'ms draw ' + (Date.now() - t1) + 'ms');
  }
};
