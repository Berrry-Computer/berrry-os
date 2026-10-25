// Email icon — envelope shape
module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = Math.floor(W / 2);
  var cy = Math.floor(H / 2);
  var s = Math.min(W, H);
  var t = Math.max(2, Math.floor(s / 18));

  var ew = Math.floor(s * 0.74);
  var eh = Math.floor(s * 0.52);
  var ex = cx - Math.floor(ew / 2);
  var ey = cy - Math.floor(eh / 2);

  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // Envelope body
  ctx.strokeRect(ex, ey, ew, eh);

  // Flap — V shape from top corners to center
  var midX = cx;
  var midY = cy + Math.floor(eh * 0.1);
  ctx.drawLine(ex, ey, midX, midY);
  ctx.drawLine(midX, midY, ex + ew, ey);
}
