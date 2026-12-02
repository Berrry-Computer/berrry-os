// Map app: who opens the map, directly or through lib/_intents.js (design
// doc page). Keys are cacheShared names. What the map uses: dev.mapparts.
var D = require('../dirflow@full/_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, x = PAD, w = W - PAD * 2;
    var top = D.title(ctx, env, 'Map: widgets', 'left: open the map directly · right: via lib/_intents.js');
    var half = Math.floor((w - GAP * 3) / 2), bh = 66, gy = bh + GAP + 18, rx = x + half + GAP * 3;
    var left = [['Home launcher', 'plain map'], ['food / schedule', 'path= pins file'], ['terminal box', 'to= name= mode=']];
    var right = [['app.event', 'Directions'], ['sms_convo', 'place in a message'], ['eventview', 'place link']];
    var L = [], Rb = [];
    for (var i = 0; i < 3; i++) {
      L.push(D.box(ctx, x, top + i * gy, half, bh, left[i][0], left[i][1]));
      Rb.push(D.box(ctx, rx, top + i * gy, half, bh, right[i][0], right[i][1]));
    }
    var iy = top + 3 * gy + 14;
    var intents = D.box(ctx, rx, iy, half, 76, 'lib/_intents.js', 'openDirections · openPlace');
    // Right column feeds _intents down a rail on the right edge.
    var rail = W - 8;
    for (var r = 0; r < 3; r++) {
      ctx.setLineWidth(RULE); ctx.drawLine(Rb[r].r, Rb[r].cy, rail, Rb[r].cy); ctx.setLineWidth(1);
    }
    D.arrow(ctx, [rail, Rb[0].cy, rail, intents.cy, intents.r, intents.cy]);
    var my = intents.b + 64, mh = 130;
    var map = D.box(ctx, x + 40, my, w - 80, mh, 'app.map', 'index.js: tiles, pins, card · _directions.js', { filled: true });
    D.arrow(ctx, [intents.cx, intents.b, intents.cx, map.y], { label: '_mapDirections · mapGoto', lx: -80, ly: 0 });
    // Left column: navigate straight to the map (params), down a left rail.
    var lrail = 8;
    for (var l = 0; l < 3; l++) {
      ctx.setLineWidth(RULE); ctx.drawLine(L[l].x, L[l].cy, lrail, L[l].cy); ctx.setLineWidth(1);
    }
    D.arrow(ctx, [lrail, L[0].cy, lrail, map.cy, map.x, map.cy]);
    ctx.setFont(FONT.small);
    ctx.fillText('navigate(app.map, params)', x + 10, iy + 22, half);
    ctx.setFont(FONT.small);
    ctx.fillText('What the map pushes and uses: next page', x, map.b + 16, w);
  }
};
