// Two chasing arrows around a circle: the refresh-mode test rig.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 18));
  var cx = w / 2, cy = h / 2, r = s * 0.3;
  ctx.setColor('#000000');
  function arc(a0, a1) {
    var n = 14;
    for (var i = 0; i <= n; i++) {
      var a = a0 + (a1 - a0) * i / n;
      ctx.fillCircle(cx + Math.cos(a) * r, cy + Math.sin(a) * r, t / 2);
    }
    for (var j = 0; j < n; j++) {
      var p = a0 + (a1 - a0) * j / n, q = a0 + (a1 - a0) * (j + 1) / n;
      ctx.setLineWidth(t);
      ctx.drawLine(cx + Math.cos(p) * r, cy + Math.sin(p) * r, cx + Math.cos(q) * r, cy + Math.sin(q) * r);
    }
    // Arrowhead at a1, pointing along the direction of travel.
    var ex = cx + Math.cos(a1) * r, ey = cy + Math.sin(a1) * r;
    var tx = -Math.sin(a1), ty = Math.cos(a1);
    var nx = Math.cos(a1), ny = Math.sin(a1);
    var L = s * 0.15, W = s * 0.12;
    ctx.fillPolygon([ex + tx * L * 0.6, ey + ty * L * 0.6,
                     ex - tx * L * 0.4 + nx * W, ey - ty * L * 0.4 + ny * W,
                     ex - tx * L * 0.4 - nx * W, ey - ty * L * 0.4 - ny * W]);
  }
  arc(Math.PI * 1.05, Math.PI * 1.8);
  arc(Math.PI * 0.05, Math.PI * 0.8);
  ctx.setLineWidth(1);
};
