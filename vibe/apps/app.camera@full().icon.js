module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h) * 0.35;
  var cx = w / 2, cy = h / 2;
  ctx.setColor('#000000');
  // Camera body
  ctx.strokeRect(cx - s, cy - s * 0.5, s * 2, s * 1.2);
  ctx.strokeRect(cx - s + 1, cy - s * 0.5 + 1, s * 2 - 2, s * 1.2 - 2);
  // Viewfinder bump
  ctx.fillRect(cx - s * 0.3, cy - s * 0.7, s * 0.6, s * 0.2);
  // Lens
  ctx.drawCircle(cx, cy + s * 0.1, s * 0.4);
  ctx.drawCircle(cx, cy + s * 0.1, s * 0.25);
};
