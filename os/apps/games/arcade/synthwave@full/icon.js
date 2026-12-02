// Synthwave Racer: a striped sun setting on a perspective road. Black on
// white, whole-pixel strokes (e-ink safe at every tile size).
module.exports = function (ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h);
  var ox = Math.round((w - s) / 2), oy = Math.round((h - s) / 2);
  var cx = ox + Math.round(s / 2), hy = oy + Math.round(s * 0.52);
  var t = Math.max(2, Math.round(s / 24));
  ctx.setColor('#000000');

  // sun: a disc above the horizon with gaps cut through its lower half
  var R = Math.round(s * 0.30), sy = hy - Math.round(R * 0.25);
  ctx.clip(ox, oy, s, hy - oy);
  ctx.fillCircle(cx, sy, R);
  ctx.unclip();
  ctx.setColor('#FFFFFF');
  for (var i = 1; i <= 3; i++) {
    var y = sy - Math.round(R * 0.50) + Math.round(i * R * 0.22);
    if (y < hy) ctx.fillRect(cx - R - 1, y, R * 2 + 2, Math.max(2, Math.round(t * (0.5 + i * 0.35))));
  }
  ctx.setColor('#000000');

  // horizon
  ctx.fillRect(ox + Math.round(s * 0.06), hy, Math.round(s * 0.88), t);

  // road: two edges converging on the vanishing point, and a dashed centre
  var bot = oy + Math.round(s * 0.94), half = Math.round(s * 0.40);
  ctx.fillPolygon([cx - t, hy, cx + t - 1, hy, cx - half + t, bot, cx - half - t, bot]);
  ctx.fillPolygon([cx - t + 1, hy, cx + t, hy, cx + half + t, bot, cx + half - t, bot]);
  var dashes = [[0.60, 0.68], [0.74, 0.84]];
  for (var d = 0; d < dashes.length; d++) {
    var y0 = oy + Math.round(s * dashes[d][0]), y1 = oy + Math.round(s * dashes[d][1]);
    var w0 = Math.max(1, Math.round(t * 0.4 * (y0 - hy) / (bot - hy) * 2)), w1 = Math.max(1, Math.round(t * 0.4 * (y1 - hy) / (bot - hy) * 2));
    ctx.fillPolygon([cx - w0, y0, cx + w0, y0, cx + w1, y1, cx - w1, y1]);
  }
  // one cross line of the grid
  var gy = oy + Math.round(s * 0.70);
  ctx.fillRect(ox + Math.round(s * 0.04), gy, Math.round(s * 0.10), Math.max(2, t - 1));
  ctx.fillRect(ox + Math.round(s * 0.86), gy, Math.round(s * 0.10), Math.max(2, t - 1));
};
