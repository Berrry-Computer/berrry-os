// Directions, Navigate (stepped): no GPS needed (Kindle, weak fix, reading
// ahead). Floating ◀ ▶ page the turns; the map frames the turn shown.
// Preview only (app.pick option).
var M = require('../dirsheet@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, I = M.INSET, K = M.KEY, i = 3;
    M.drawMapAt(ctx, { x: 0, y: 0, w: W, h: H }, i, 1.8, W / 2, H * 0.5, { focus: i, done: i });
    M.banner(ctx, I, I, W - 2 * I, M.STEPS[i], { then: M.STEPS[i + 1] });
    var y = H - I - K;
    M.floatKey(ctx, 'prev', I, y, K);
    var px = I + K + GAP, pw = W - 2 * I - 3 * (K + GAP);
    M.plate(ctx, px, y, pw, K);
    ctx.setFont(FONT.title, 'bold');
    ctx.fillText('Step ' + (i + 1) + ' of ' + M.STEPS.length, px + GAP * 2, y + 10, pw - GAP * 3);
    ctx.setFont(FONT.small);
    ctx.fillText('No GPS · ▶ for the next turn', px + GAP * 2, y + 42, pw - GAP * 3);
    M.floatKey(ctx, 'next', px + pw + GAP, y, K);
    M.floatKey(ctx, 'close', W - I - K, y, K, K, true);
  }
};
