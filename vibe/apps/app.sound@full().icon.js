module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h) * 0.3;
  ctx.setColor('#000000');
  // Speaker cone
  ctx.fillRect(cx - s * 0.6, cy - s * 0.3, s * 0.4, s * 0.6);
  ctx.drawLine(cx - s * 0.2, cy - s * 0.3, cx + s * 0.2, cy - s * 0.8);
  ctx.drawLine(cx - s * 0.2, cy + s * 0.3, cx + s * 0.2, cy + s * 0.8);
  ctx.drawLine(cx + s * 0.2, cy - s * 0.8, cx + s * 0.2, cy + s * 0.8);
  // Sound waves
  ctx.drawCircle(cx + s * 0.5, cy, s * 0.3);
  ctx.drawCircle(cx + s * 0.5, cy, s * 0.55);
  ctx.drawCircle(cx + s * 0.5, cy, s * 0.8);
};
