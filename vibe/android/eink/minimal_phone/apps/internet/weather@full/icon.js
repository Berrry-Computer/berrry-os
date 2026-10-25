module.exports = function(ctx, env) {
  var w = env.w, h = env.h, cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 25));
  var r = Math.floor(S * 0.18);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  // Outline sun disc with rays.
  ctx.drawCircle(cx, cy, r);
  // 8 rays
  ctx.setLineWidth(t);
  var ro = r + Math.floor(S * 0.03), rl = Math.floor(S * 0.12);
  for (var i = 0; i < 8; i++) {
    var a = i * Math.PI / 4, cos = Math.cos(a), sin = Math.sin(a);
    ctx.drawLine(cx + cos * ro, cy + sin * ro, cx + cos * (ro + rl), cy + sin * (ro + rl));
  }
  ctx.setLineWidth(1);
};
