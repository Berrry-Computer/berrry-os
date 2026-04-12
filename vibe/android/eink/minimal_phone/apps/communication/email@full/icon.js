// Email icon — envelope shape
module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = Math.floor(W / 2);
  var cy = Math.floor(H / 2);
  var s = Math.min(W, H);
  var t = Math.max(2, Math.floor(s / 25));

  var ew = Math.floor(W * 0.55);
  var eh = Math.floor(H * 0.4);
  var ex = cx - Math.floor(ew / 2);
  var ey = cy - Math.floor(eh / 2);

  ctx.setColor('#000000');

  // Envelope body
  for (var i = 0; i < t; i++) ctx.strokeRect(ex + i, ey + i, ew - i * 2, eh - i * 2);

  // Flap — V shape from top corners to center
  var midX = cx;
  var midY = cy + 2;
  for (var i = 0; i < t; i++) {
    ctx.drawLine(ex + i, ey, midX, midY + i);
    ctx.drawLine(midX, midY + i, ex + ew - i, ey);
  }
}
