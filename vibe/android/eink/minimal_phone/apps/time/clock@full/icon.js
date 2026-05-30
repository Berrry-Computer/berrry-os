module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var r = Math.floor(s * 0.34);

  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.drawCircle(cx, cy, r);

  // 12 o'clock tick (small notch at top)
  for (var i = 0; i < t; i++) ctx.drawLine(cx + i - Math.floor(t / 2), cy - r + 1, cx + i - Math.floor(t / 2), cy - r + Math.floor(r * 0.18));

  // Classic 10:10 hands.
  // Minute hand: from center to upper-right (≈ 2 o'clock direction), longer.
  var mAng = -Math.PI / 2 + Math.PI / 6; // -60° from up
  var mLen = r * 0.78;
  // Hour hand: upper-left (≈ 10 o'clock direction), shorter.
  var hAng = -Math.PI / 2 - Math.PI / 6; // -120°
  var hLen = r * 0.55;

  function thickLine(x1, y1, x2, y2) {
    var dx = x2 - x1, dy = y2 - y1;
    var L = Math.sqrt(dx * dx + dy * dy);
    var nx = -dy / L, ny = dx / L;
    var half = t / 2;
    var poly = [
      x1 + nx * half, y1 + ny * half,
      x2 + nx * half, y2 + ny * half,
      x2 - nx * half, y2 - ny * half,
      x1 - nx * half, y1 - ny * half
    ];
    ctx.fillPolygon(poly);
  }
  thickLine(cx, cy, cx + Math.cos(mAng) * mLen, cy + Math.sin(mAng) * mLen);
  thickLine(cx, cy, cx + Math.cos(hAng) * hLen, cy + Math.sin(hAng) * hLen);

  ctx.fillCircle(cx, cy, t + 1);
};
