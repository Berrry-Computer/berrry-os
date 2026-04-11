module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h) * 0.3;
  ctx.setColor('#000000');
  // Microphone body
  ctx.strokeRect(cx - s * 0.35, cy - s, s * 0.7, s * 1.3);
  ctx.strokeRect(cx - s * 0.35 + 1, cy - s + 1, s * 0.7 - 2, s * 1.3 - 2);
  // Rounded top
  ctx.drawCircle(cx, cy - s, s * 0.35);
  // Stand
  ctx.drawLine(cx, cy + s * 0.3, cx, cy + s * 0.8);
  ctx.fillRect(cx - s * 0.3, cy + s * 0.75, s * 0.6, 3);
  // Arc around mic
  var arcR = s * 0.55;
  ctx.drawLine(cx - arcR, cy - s * 0.2, cx - arcR, cy + s * 0.15);
  ctx.drawLine(cx + arcR, cy - s * 0.2, cx + arcR, cy + s * 0.15);
};
