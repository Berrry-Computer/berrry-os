// Directions, Overview > Steps: the list rises as a sheet over the map, the
// route stays visible above it. Preview only (app.pick option).
var M = require('../dirsheet@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, K = M.KEY, I = M.INSET;
    var sheetY = Math.round(H * 0.36);
    M.drawMap(ctx, { x: 110, y: 30, w: W - 220, h: sheetY - 50 },
              { view: { x: 0, y: 0, w: W, h: sheetY } });
    M.floatKey(ctx, 'back', I, I, K);
    ctx.setColor('#FFFFFF'); ctx.fillRect(0, sheetY, W, H - sheetY);
    ctx.setColor('#000000'); ctx.fillRect(0, sheetY, W, RULE);
    ctx.fillRect(W / 2 - 30, sheetY + 8, 60, 5);
    var x = PAD, w = W - PAD * 2, y = sheetY + 22;
    ctx.setFont(FONT.title, 'bold');
    ctx.fillText('Walk ' + M.SUMMARY.time + ' · ' + M.SUMMARY.dist, x, y, w);
    y += 34;
    ctx.fillRect(x, y, w, RULE);
    var b = K, footY = H - I - b, rowH = 60;
    var rows = Math.max(1, Math.floor((footY - GAP - y) / rowH));
    for (var i = 0; i < Math.min(rows, M.STEPS.length); i++) {
      var st = M.STEPS[i], ry = y + i * rowH;
      M.arrow(ctx, st.turn, x, ry + 9, 42);
      ctx.setFont(FONT.small);
      ctx.fillText(st.verb, x + 58, ry + 7);
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText(st.street, x + 58, ry + 27, w - 58 - 80);
      ctx.setFont(FONT.body);
      if (st.dist) { var dm = ctx.measureText(st.dist).width; ctx.fillText(st.dist, x + w - dm, ry + 19); }
      ctx.fillRect(x + 58, ry + rowH - RULE, w - 58, RULE);
    }
    M.floatKey(ctx, 'prev', I, footY, b);
    ctx.setFont(FONT.body, 'bold');
    var pg = '1/' + Math.ceil(M.STEPS.length / rows), pm = ctx.measureText(pg).width;
    ctx.fillText(pg, I + b + (110 - pm) / 2, footY + (b - 22) / 2);
    M.floatKey(ctx, 'next', I + b + 110, footY, b);
    var sx = I + 2 * b + 110 + GAP;
    M.floatKey(ctx, 'Start ▶', sx, footY, W - I - sx, b, true);
  }
};
