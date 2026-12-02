// Jobs icon: three stacked task rows, the middle one with a progress bar.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var x0 = Math.floor(w * 0.18), x1 = Math.floor(w * 0.82);
  var rowH = Math.floor(s * 0.16);
  var gap = Math.floor(s * 0.08);
  var y0 = Math.floor(h / 2 - (rowH * 3 + gap * 2) / 2);
  var dot = Math.max(t, Math.floor(rowH * 0.5));

  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  for (var i = 0; i < 3; i++) {
    var y = y0 + i * (rowH + gap);
    var cy = y + Math.floor(rowH / 2);
    // bullet
    ctx.fillCircle(x0 + Math.floor(dot / 2), cy, Math.floor(dot / 2));
    var bx = x0 + dot + gap;
    if (i === 1) {
      // progress bar: outline with a filled 60% run
      ctx.setLineWidth(t);
      ctx.strokeRect(bx, y, x1 - bx, rowH);
      ctx.fillRect(bx, y, Math.floor((x1 - bx) * 0.6), rowH);
    } else {
      ctx.fillRect(bx, cy - Math.floor(t / 2), (i === 0 ? x1 : Math.floor(x1 * 0.8)) - bx, t);
    }
  }
};
