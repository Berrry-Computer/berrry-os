// Email icon — envelope shape
module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = Math.floor(W / 2);
  var cy = Math.floor(H / 2);
  var s = Math.min(W, H);
  var t = Math.max(2, Math.floor(s / 25));

  var ew = Math.floor(s * 0.37) * 2;   // even, so the V's tip is on a pixel edge
  var eh = Math.floor(s * 0.54);
  var ex = cx - Math.floor(ew / 2);
  var ey = cy - Math.floor(eh / 2);

  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);

  // Envelope body
  ctx.strokeRect(ex, ey, ew, eh);

  // Flap — a 45-degree V from the top corners (whole-pixel 1:1 steps), clipped
  // to the body so the stroke ends don't poke out past the corners.
  var half = ew / 2;
  ctx.clip(ex, ey, ew, eh);
  ctx.drawLine(ex, ey, ex + half, ey + half);
  ctx.drawLine(ex + half, ey + half, ex + ew, ey);
  ctx.unclip();
  ctx.setLineWidth(1);
}
