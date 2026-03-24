module.exports = function(ctx, env) {
    var w = env.w, h = env.h, cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var r = Math.floor(Math.min(w, h) * 0.16);
    ctx.fillCircle(cx, cy, r); ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, r - 3);
    ctx.setColor('#000000'); ctx.fillCircle(cx, cy, 3);
    var rl = Math.floor(Math.min(w, h) * 0.12), ro = r + 3;
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4, cos = Math.cos(a), sin = Math.sin(a);
      ctx.drawLine(cx + Math.floor(cos * ro), cy + Math.floor(sin * ro), cx + Math.floor(cos * (ro + rl)), cy + Math.floor(sin * (ro + rl)));
      if (i % 2 === 0) { ctx.drawLine(cx + Math.floor(cos * ro) + 1, cy + Math.floor(sin * ro), cx + Math.floor(cos * (ro + rl)) + 1, cy + Math.floor(sin * (ro + rl))); }
    }
}
