module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h) * 0.35;
  ctx.setColor('#000000');
  // Phone handset shape
  ctx.fillRect(cx - s * 0.2, cy - s, s * 0.4, s * 0.35);
  ctx.fillRect(cx - s * 0.2, cy + s * 0.65, s * 0.4, s * 0.35);
  ctx.fillRect(cx - s * 0.1, cy - s * 0.65, s * 0.2, s * 1.3);
  // Earpiece and mouthpiece circles
  ctx.fillCircle(cx, cy - s * 0.75, s * 0.15);
  ctx.fillCircle(cx, cy + s * 0.75, s * 0.15);
};
