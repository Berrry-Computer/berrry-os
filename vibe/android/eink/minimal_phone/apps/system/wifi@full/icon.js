module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h) * 0.3;
  ctx.setColor('#000000');
  // WiFi arcs
  ctx.drawCircle(cx, cy + s * 0.5, s * 0.3);
  ctx.drawCircle(cx, cy + s * 0.5, s * 0.6);
  ctx.drawCircle(cx, cy + s * 0.5, s * 0.9);
  // Dot at center bottom
  ctx.fillCircle(cx, cy + s * 0.5, s * 0.1);
};
