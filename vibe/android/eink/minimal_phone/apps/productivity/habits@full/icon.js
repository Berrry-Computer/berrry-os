// A streak: linked circles, the first two checked, the next one open.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var n = 3, r = Math.floor(s * 0.14), gap = Math.floor(s * 0.31);
  var x0 = w / 2 - gap * (n - 1) / 2, cy = h / 2;
  ctx.setColor('#000000');
  ctx.setLineWidth(Math.max(2, Math.floor(s / 18)));
  ctx.fillRect(x0, cy - Math.floor(t / 2), gap * (n - 1), t);
  for (var i = 0; i < n; i++) {
    var cx = x0 + i * gap;
    if (i < n - 1) {
      ctx.fillCircle(cx, cy, r);
      ctx.setColor('#ffffff');
      ctx.drawLine(cx - r * 0.5, cy, cx - r * 0.1, cy + r * 0.4);
      ctx.drawLine(cx - r * 0.1, cy + r * 0.4, cx + r * 0.55, cy - r * 0.4);
      ctx.setColor('#000000');
    } else {
      ctx.setColor('#ffffff');
      ctx.fillCircle(cx, cy, r);
      ctx.setColor('#000000');
      ctx.drawCircle(cx, cy, r);
    }
  }
  ctx.setLineWidth(1);
};
