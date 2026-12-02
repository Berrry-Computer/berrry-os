// Decks: a slide on a stand -- a frame with a heading bar and two bullets.
module.exports = function (ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var fw = Math.floor(s * 0.78), fh = Math.floor(s * 0.5);
  var fx = Math.floor((w - fw) / 2), fy = Math.floor((h - s * 0.74) / 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(fx, fy, fw, fh);
  ctx.fillRect(fx + Math.floor(fw * 0.12), fy + Math.floor(fh * 0.2), Math.floor(fw * 0.5), t * 2);
  for (var i = 0; i < 2; i++) {
    var by = fy + Math.floor(fh * (0.52 + i * 0.22));
    ctx.fillRect(fx + Math.floor(fw * 0.12), by, t * 2, t * 2);
    ctx.fillRect(fx + Math.floor(fw * 0.12) + t * 4, by, Math.floor(fw * (i ? 0.4 : 0.55)), Math.max(1, t - 1));
  }
  var cx = Math.floor(w / 2), sy = fy + fh;
  ctx.fillRect(cx - Math.floor(t / 2), sy, t, Math.floor(s * 0.14));
  ctx.strokePolyline([cx - Math.floor(fw * 0.22), sy + Math.floor(s * 0.24), cx, sy + Math.floor(s * 0.12), cx + Math.floor(fw * 0.22), sy + Math.floor(s * 0.24)], false);
  ctx.setLineWidth(1);
};
