module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h) * 0.35;
  var cx = w / 2, cy = h / 2;
  ctx.setColor('#000000');
  // Frame
  ctx.strokeRect(cx - s, cy - s * 0.8, s * 2, s * 1.6);
  ctx.strokeRect(cx - s + 1, cy - s * 0.8 + 1, s * 2 - 2, s * 1.6 - 2);
  // Mountain
  ctx.drawLine(cx - s * 0.6, cy + s * 0.4, cx - s * 0.1, cy - s * 0.2);
  ctx.drawLine(cx - s * 0.1, cy - s * 0.2, cx + s * 0.2, cy + s * 0.1);
  ctx.drawLine(cx + s * 0.2, cy + s * 0.1, cx + s * 0.6, cy - s * 0.3);
  ctx.drawLine(cx + s * 0.6, cy - s * 0.3, cx + s * 0.8, cy + s * 0.4);
  // Sun
  ctx.fillCircle(cx - s * 0.4, cy - s * 0.35, s * 0.15);
};
