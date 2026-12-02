// Docs: a page with a folded corner, a heading bar and three text lines.
module.exports = function (ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var pw = Math.floor(s * 0.6), ph = Math.floor(s * 0.76);
  var px = Math.floor((w - pw) / 2), py = Math.floor((h - ph) / 2), f = Math.floor(pw * 0.28);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokePolyline([px, py, px + pw - f, py, px + pw, py + f, px + pw, py + ph, px, py + ph], true);
  ctx.strokePolyline([px + pw - f, py, px + pw - f, py + f, px + pw, py + f], false);
  var lx = px + Math.floor(pw * 0.16), lw = pw - Math.floor(pw * 0.32);
  ctx.fillRect(lx, py + Math.floor(ph * 0.3), Math.floor(lw * 0.7), t * 2);
  for (var i = 0; i < 3; i++) ctx.fillRect(lx, py + Math.floor(ph * (0.48 + i * 0.14)), i === 2 ? Math.floor(lw * 0.6) : lw, Math.max(1, t - 1));
  ctx.setLineWidth(1);
};
