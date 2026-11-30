// Map app: what the map is made of, the screens it pushes and the libs it
// calls (design doc page).
var D = require('../dirflow@full/_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, x = PAD, w = W - PAD * 2;
    var top = D.title(ctx, env, 'Map: parts', 'inside app.map, the screens it pushes, the libs it calls');
    var half = Math.floor((w - GAP * 3) / 2), rx = x + half + GAP * 3, bh = 56;
    // The app: two files
    var idx = D.box(ctx, x, top, half, 70, 'index.js', 'tiles, pins, card, pan');
    var dir = D.box(ctx, rx, top, half, 70, '_directions.js', 'Overview, Navigate', { filled: true });
    ctx.setLineWidth(RULE); ctx.strokeRect(x - 6, top - 6, w + 12, 82); ctx.setLineWidth(1);
    ctx.setFont(FONT.small, 'bold'); ctx.fillText('app.map', x, top + 80);
    D.arrow(ctx, [idx.r, idx.cy, dir.x, dir.cy], { both: true });
    // Screens it pushes
    var sy = top + 118;
    var ms = D.box(ctx, x, sy, half, bh, 'app.mapsearch', 'Nominatim search');
    var vd = D.box(ctx, rx, sy, half, bh, 'modal_host', '+ app.venue_detail');
    D.arrow(ctx, [ms.cx - 20, idx.b + 6, ms.cx - 20, ms.y], { label: 'F / search', lx: -10 });
    D.arrow(ctx, [ms.cx + 30, ms.y, ms.cx + 30, idx.b + 6], { label: 'mapGoto', lx: 44 });
    D.arrow(ctx, [idx.r - 20, idx.b + 6, idx.r - 20, sy - 14, vd.cx, sy - 14, vd.cx, vd.y], { label: 'Details', lx: 60, ly: 0 });
    ctx.setFont(FONT.small);
    ctx.fillText('back: _venueGoto (Show on map)', rx, vd.b + 6, half);
    ctx.fillText('or _mapDirections (Directions)', rx, vd.b + 24, half);
    // Libraries
    var ly = vd.b + 66, lh = 62, gy = lh + GAP + 22;
    var route = D.box(ctx, rx, ly, half, lh, 'lib/_route.js', 'Valhalla, data/routes');
    var loc = D.box(ctx, rx, ly + gy, half, lh, 'location provider', 'watch(): gps + network');
    var andr = D.box(ctx, rx, ly + gy * 2, half, lh, 'lib/_android.js', 'keepScreenOn, vibrate');
    var tiles = D.box(ctx, x, ly, half, lh, 'lib/_maptiles.js', 'OpenFreeMap, disk cache');
    var rend = D.box(ctx, x, ly + gy, half, lh, 'lib/_maprender.js', 'draw; heading-up turn');
    var st = D.box(ctx, x, ly + gy * 2, half, lh, 'env.state', 'view, dir {phase, step}');
    // Who calls what: directions down the right, the map down the left.
    var rail = W - 8, lrail = 8;
    ctx.setColor('#000000'); ctx.setLineWidth(RULE);
    ctx.drawLine(rail, dir.cy, rail, andr.cy);
    ctx.drawLine(lrail, idx.cy, lrail, st.cy);
    ctx.setLineWidth(1);
    D.arrow(ctx, [dir.r, dir.cy, rail, dir.cy]);
    D.arrow(ctx, [rail, route.cy, route.r, route.cy]);
    D.arrow(ctx, [rail, loc.cy, loc.r, loc.cy]);
    D.arrow(ctx, [rail, andr.cy, andr.r, andr.cy]);
    D.arrow(ctx, [idx.x, idx.cy, lrail, idx.cy]);
    D.arrow(ctx, [lrail, tiles.cy, tiles.x, tiles.cy]);
    D.arrow(ctx, [lrail, rend.cy, rend.x, rend.cy]);
    D.arrow(ctx, [lrail, st.cy, st.x, st.cy]);
    ctx.setFont(FONT.small);
    ctx.fillText('left: index.js calls · right: _directions.js calls', x, andr.b + 10, w);
  }
};
