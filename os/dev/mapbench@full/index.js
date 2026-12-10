// Map paint benchmark (dev): decodes the cached vector tiles of a view and
// paints them with lib/_maprender.js the way app.map's tiles texture does,
// several times, and reports per phase, per tile and per ctx call.
//
//   berrry-js-runner ... --w 1626 --h 2954 --params '{"scale":2.625}' dev/mapbench@full/index.js
//
// params: scale (map density, default 2.625 = A142), places
// [[name, lat, lon], ...], zooms [..], reps (default 3), color (default true),
// out (data-relative JSON path, default mapbench-out.json).
// Tiles come from <data>/cache/maptiles (copy a device's cache there).
// Results: one 'mapbench ' log line per view, and the JSON file.

var maptiles = require('./_maptiles.js');
var maprender = require('./_maprender.js');

var TILE = 256;
var _done = false;

function lon2x(lon, F) { return (lon + 180) / 360 * F; }
function lat2y(lat, F) { var r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * F; }

function grid(z, scale, lat, lon, W, H, st) {
  var zl = Math.floor(z + 1e-9);
  var dz = Math.max(st.minzoom, Math.min(st.maxzoom, zl === 12 ? 12 : zl - 1));
  var F = Math.pow(2, z) * TILE * scale, cx = lon2x(lon, F), cy = lat2y(lat, F);
  var size = TILE * scale * Math.pow(2, z - dz), x0 = cx - W / 2, y0 = cy - H / 2;
  return { dz: dz, size: size, x0: x0, y0: y0, tx0: Math.floor(x0 / size), tx1: Math.floor((x0 + W - 1) / size),
           ty0: Math.floor(y0 / size), ty1: Math.floor((y0 + H - 1) / size) };
}

// A ctx stand-in that counts calls and vertices, optionally forwarding.
function counter(real) {
  var c = { calls: {}, verts: 0, px: 0 };
  function hit(k) { c.calls[k] = (c.calls[k] || 0) + 1; }
  var names = ['setColor', 'setAlpha', 'setLineWidth', 'setAntialias', 'setLineDash', 'fillRect', 'drawLine',
               'fillCircle', 'setFont', 'measureText', 'fillText', 'save', 'restore', 'clip', 'unclip', 'strokeRect',
               'setLineCap', 'setLineJoin', 'drawImage', 'setTransform', 'translate', 'scale', 'resetTransform', 'getTransform'];
  var w = { stats: c };
  names.forEach(function (k) {
    w[k] = function () {
      hit(k);
      if (k === 'drawLine') c.verts += 2;
      if (k === 'strokePolyline') c.verts += (arguments[0].length >> 1);
      if (k === 'measureText' && !real) return { width: 10, height: 10, ascent: 8, descent: 2 };
      return real && real[k] ? real[k].apply(real, arguments) : undefined;
    };
  });
  w.strokePolyline = function (a, cl, sc, dx, dy, tol, cut) {
    hit('strokePolyline'); c.verts += a.length >> 1;
    if (real) return real.strokePolyline.apply(real, arguments);
  };
  w.fillPolygon = function (a, b, cc, d) {
    hit('fillPolygon'); c.verts += a.length >> 1;
    if (real) return arguments.length >= 4 ? real.fillPolygon(a, b, cc, d) : real.fillPolygon(a);
  };
  if (real && real.drawImageData) w.drawImageData = real.drawImageData.bind(real);
  return w;
}

function run(ctx, env) {
  var p = env.params || {}, scale = p.scale || 2.625, reps = p.reps || 3, color = p.color !== false;
  var W = env.w, H = env.h;
  var places = p.places || [['SF', 37.7880, -122.4010], ['BK', 37.8705, -122.2685]];
  var zooms = p.zooms || [11, 12, 13, 14, 15, 16, 17, 18];
  var st = maptiles.status(env), results = [];
  for (var pi = 0; pi < places.length; pi++) {
    for (var zi = 0; zi < zooms.length; zi++) {
      var z = zooms[zi], pl = places[pi], G = grid(z, scale, pl[1], pl[2], W, H, st);
      var zd = z + (scale >= 2 ? 1 : 0), detail = zd >= 17 ? 2 : zd >= 16 ? 1 : 0;
      maptiles.release();
      maptiles.reserve((G.tx1 - G.tx0 + 1) * (G.ty1 - G.ty0 + 1));
      var list = [], dec = [], missing = 0;
      for (var ty = G.ty0; ty <= G.ty1; ty++) for (var tx = G.tx0; tx <= G.tx1; tx++) {
        var t0 = Date.now(), t = maptiles.get(env, G.dz, tx, ty, null, detail), dt = Date.now() - t0;
        if (!t) { missing++; continue; }
        dec.push(dt);
        list.push({ tile: t, ox: Math.round(tx * G.size - G.x0), oy: Math.round(ty * G.size - G.y0), size: G.size });
      }
      var o = function (prof, labels) {
        return { labels: !!labels, prof: prof, zoom: z, detailZoom: zd, color: color, top: 0, bottom: H, left: 0, right: W,
                 boxes: [], w: W, h: H, rot: 0, px: W / 2, py: H / 2, scale: scale };
      };
      var paints = [], phases = null;
      for (var r = 0; r < reps; r++) {
        ctx.setColor('#FFFFFF'); ctx.fillRect(0, 0, W, H);
        var prof = {}, a = Date.now();
        maprender.draw(ctx, env, list, o(prof));
        paints.push(Date.now() - a);
        if (!phases || paints[r] <= Math.min.apply(null, paints.slice(0, r))) phases = prof;
      }
      // JS only: the same walk with every draw call a no-op.
      var nul = counter(null), nprof = {}, a2 = Date.now();
      maprender.draw(nul, env, list, o(nprof));
      var jsMs = Date.now() - a2;
      var a3 = Date.now();
      var cands = maprender.collect(env, list, { zoom: z, detailZoom: zd, scale: scale, w: W, h: H });
      var collectMs = Date.now() - a3;
      var pts = 0, feats = 0;
      for (var li = 0; li < list.length; li++) for (var ln in list[li].tile) { pts += list[li].tile[ln].pts.length >> 1; feats += list[li].tile[ln].n; }
      var res = { place: pl[0], z: z, dz: G.dz, tiles: list.length, missing: missing, decode: dec, decodeSum: dec.reduce(function (s, v) { return s + v; }, 0),
                  paint: paints, phases: phases, js: jsMs, jsPhases: nprof, collect: collectMs, labels: cands.length,
                  calls: nul.stats.calls, verts: nul.stats.verts, tilePts: pts, tileFeats: feats };
      results.push(res);
      env.log('mapbench ' + JSON.stringify(res));
    }
  }
  env.fs.write(p.out || 'mapbench-out.json', JSON.stringify(results));
}

module.exports = {
  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (_done) return;
    _done = true;
    try { run(ctx, env); } catch (e) { env.log('mapbench error ' + e + ' ' + (e && e.stack)); }
  }
};
