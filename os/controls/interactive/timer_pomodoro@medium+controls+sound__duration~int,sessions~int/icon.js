module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 4;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 22));
  var r = Math.floor(S * 0.30);
  ctx.setColor('#000000');
  // Timer body — thick ring
  ctx.setLineWidth(t);
  ctx.drawCircle(cx, cy, r);
  // Stem on top
  ctx.fillRect(cx - Math.floor(t / 2), cy - r - Math.floor(S * 0.08), t, Math.floor(S * 0.08));
  // Hand
  ctx.drawLine(cx, cy, cx - Math.floor(r * 0.4), cy - Math.floor(r * 0.55));
  ctx.setLineWidth(1);
  // Hub
  ctx.fillCircle(cx, cy, t);
};
