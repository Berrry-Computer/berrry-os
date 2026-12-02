// Directions, Navigate (live): the map fills the screen and follows you; the
// next turn floats on top with the one after it, what's left floats at the
// bottom with Steps and End. Recenter shows after you pan away.
// Preview only (app.pick option).
var M = require('./_mock.js');

function bottomRow(ctx, W, H, big, small, keys) {
  var K = M.KEY, I = M.INSET, y = H - I - K;
  var kx = W - I - keys.length * (K + GAP) + GAP;
  M.plate(ctx, I, y, kx - GAP - I, K);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(big, I + GAP * 2, y + 10, kx - I - GAP * 4);
  ctx.setFont(FONT.small);
  ctx.fillText(small, I + GAP * 2, y + 42, kx - I - GAP * 4);
  for (var i = 0; i < keys.length; i++) M.floatKey(ctx, keys[i], kx + i * (K + GAP), y, K, K, keys[i] === 'close');
  return y;
}

module.exports = {
  bottomRow: bottomRow,
  render: function (ctx, env) {
    var W = env.w, H = env.h, I = M.INSET;
    M.drawMapAt(ctx, { x: 0, y: 0, w: W, h: H }, 0.7, 1.8, W / 2, H * 0.5, { progress: 0.7 });
    M.banner(ctx, I, I, W - 2 * I, M.STEPS[1], { then: M.STEPS[2] });
    var y = bottomRow(ctx, W, H, M.SUMMARY.left + ' · ' + M.SUMMARY.leftDist,
                      'arrive ' + M.SUMMARY.eta, ['list', 'close']);
    M.floatKey(ctx, 'recenter', W - I - M.KEY, y - GAP - M.KEY, M.KEY);
  }
};
