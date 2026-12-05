// Drawing primitives: an outlined square, a filled circle over its corner and
// a filled triangle. The triangle uses a 1:2 slope so its edges step evenly on
// a 1-bit panel.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var u = Math.floor(s * 0.36);           // half the drawing's extent
  var x0 = Math.floor(w / 2) - u, y0 = Math.floor(h / 2) - u;
  var q = Math.floor(u * 1.1);            // square side
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);
  ctx.strokeRect(x0, y0, q, q);
  ctx.setLineWidth(1);
  var r = Math.floor(u * 0.5);
  ctx.fillCircle(x0 + q, y0 + q, r);
  // Triangle in the top-right: base 2b, height 2b.
  var b = Math.floor(u * 0.38);
  var tx = x0 + u * 2 - b, ty = y0;
  ctx.fillPolygon([tx, ty, tx + b, ty + b * 2, tx - b, ty + b * 2]);
};
