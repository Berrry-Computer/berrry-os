module.exports = function(ctx, env) {
  var w = env.w, h = env.h, cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 18)); // bold rays
  var r = Math.floor(S * 0.17);
  ctx.setColor('#000000');
  // Solid sun disc — reads far bolder than a thin ring
  ctx.fillCircle(cx, cy, r);
  // 8 thick rays
  ctx.setLineWidth(t);
  var ro = r + Math.floor(S * 0.05), rl = Math.floor(S * 0.13);
  for (var i = 0; i < 8; i++) {
    var a = i * Math.PI / 4, cos = Math.cos(a), sin = Math.sin(a);
    ctx.drawLine(cx + cos * ro, cy + sin * ro, cx + cos * (ro + rl), cy + sin * (ro + rl));
  }
  ctx.setLineWidth(1);
};
