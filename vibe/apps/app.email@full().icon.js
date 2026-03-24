// Email icon — envelope shape
module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = Math.floor(W / 2);
  var cy = Math.floor(H / 2);

  var ew = Math.floor(W * 0.55);
  var eh = Math.floor(H * 0.4);
  var ex = cx - Math.floor(ew / 2);
  var ey = cy - Math.floor(eh / 2);

  ctx.setColor('#000000');

  // Envelope body
  ctx.strokeRect(ex, ey, ew, eh);
  // Extra thickness
  ctx.strokeRect(ex + 1, ey + 1, ew - 2, eh - 2);

  // Flap — V shape from top corners to center
  var midX = cx;
  var midY = cy + 2;
  ctx.drawLine(ex, ey, midX, midY);
  ctx.drawLine(ex + 1, ey, midX, midY + 1);
  ctx.drawLine(midX, midY, ex + ew, ey);
  ctx.drawLine(midX, midY + 1, ex + ew - 1, ey);
}
