module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h) * 0.35;
  ctx.setColor('#000000');
  // Speech bubble
  ctx.strokeRect(cx - s, cy - s * 0.7, s * 2, s * 1.2);
  ctx.strokeRect(cx - s + 1, cy - s * 0.7 + 1, s * 2 - 2, s * 1.2 - 2);
  // Tail
  ctx.drawLine(cx - s * 0.3, cy + s * 0.5, cx - s * 0.6, cy + s * 0.9);
  ctx.drawLine(cx - s * 0.6, cy + s * 0.9, cx, cy + s * 0.5);
  // Lines inside
  ctx.fillRect(cx - s * 0.6, cy - s * 0.25, s * 1.2, 2);
  ctx.fillRect(cx - s * 0.6, cy + s * 0.05, s * 0.8, 2);
};
