// Notifications icon: a small pile of three paper slips, the front one with
// two lines of text (the shade's first-run art).
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var sw = Math.floor(s * 0.56), sh = Math.floor(s * 0.3), step = Math.floor(s * 0.09);
  var x0 = Math.floor((w - sw) / 2), y0 = Math.floor((h - (sh + step * 2)) / 2);

  ctx.setLineWidth(t);
  for (var i = 2; i >= 0; i--) {
    var x = x0 + (i - 1) * step, y = y0 + (2 - i) * step;
    ctx.setColor('#FFFFFF');
    ctx.fillRect(x, y, sw, sh);
    ctx.setColor('#000000');
    ctx.strokeRect(x, y, sw, sh);
    if (i === 0) {
      var lx = x + Math.floor(sw * 0.14);
      ctx.fillRect(lx, y + Math.floor(sh * 0.3), Math.floor(sw * 0.45), t + 1);
      ctx.fillRect(lx, y + Math.floor(sh * 0.6), Math.floor(sw * 0.7), t);
    }
  }
  ctx.setLineWidth(1);
};
