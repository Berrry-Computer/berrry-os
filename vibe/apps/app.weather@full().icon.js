module.exports = function(ctx, env) {
    var w = env.w, h = env.h, cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var r = Math.floor(s * 0.16);
    ctx.fillCircle(cx, cy, r); ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, r - t);
    ctx.setColor('#000000'); ctx.fillCircle(cx, cy, t + 1);
    var rl = Math.floor(s * 0.12), ro = r + 3;
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4, cos = Math.cos(a), sin = Math.sin(a);
      for (var j = 0; j < t; j++) {
        ctx.drawLine(cx + Math.floor(cos * ro) + (i >= 2 && i <= 6 ? j : 0), cy + Math.floor(sin * ro) + (i <= 2 || i >= 6 ? j : 0),
                     cx + Math.floor(cos * (ro + rl)) + (i >= 2 && i <= 6 ? j : 0), cy + Math.floor(sin * (ro + rl)) + (i <= 2 || i >= 6 ? j : 0));
      }
    }
}
