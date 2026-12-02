// Directions, Overview: the whole route on a full-bleed map; everything else
// floats on it. Back + from/to, the modes with their times, and at the bottom
// the summary with Start, a Steps key above it. Preview only (app.pick option).
var M = require('../dirsheet@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, K = M.KEY, I = M.INSET;
    var topH = I + K + GAP + 56, botY = H - I - K;
    // The route is fitted into the band the plates leave free.
    M.drawMap(ctx, { x: 70, y: topH + 40, w: W - 140, h: botY - K - GAP - topH - 60 },
              { view: { x: 0, y: 0, w: W, h: H } });
    M.floatKey(ctx, 'back', I, I, K);
    M.fromTo(ctx, I + K + GAP, I, W - 2 * I - K - GAP, K / 2);
    M.modeChips(ctx, I, I + K + GAP, W - 2 * I, 56, 'Walk');
    var sw = 170, pw = W - 2 * I - sw - GAP;
    M.plate(ctx, I, botY, pw, K);
    ctx.setFont(FONT.title, 'bold');
    ctx.fillText(M.SUMMARY.time + '  ·  ' + M.SUMMARY.dist, I + GAP * 2, botY + 10, pw - GAP * 3);
    ctx.setFont(FONT.small);
    ctx.fillText('arrive ' + M.SUMMARY.eta + ' · ' + M.SUMMARY.via, I + GAP * 2, botY + 42, pw - GAP * 3);
    M.floatKey(ctx, 'Start ▶', W - I - sw, botY, sw, K, true);
    M.floatKey(ctx, 'list', W - I - K, botY - GAP - K, K);
  }
};
