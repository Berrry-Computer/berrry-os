module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  ctx.setColor('#000000');
  // Three stacked chord-symbol rectangles
  var rw = Math.floor(s * 0.62);
  var rh = Math.floor(s * 0.14);
  var gap = Math.floor(s * 0.06);
  var x = Math.floor((w - rw) / 2);
  var y = Math.floor((h - (rh * 3 + gap * 2)) / 2);
  ctx.setLineWidth(Math.max(2, Math.floor(s / 25)));
  for (var i = 0; i < 3; i++) {
    ctx.strokeRect(x, y + i * (rh + gap), rw, rh);
  }
  // Tiny dot inside each = chord letter placeholder
  var dotR = Math.max(2, Math.floor(s / 28));
  for (var j = 0; j < 3; j++) {
    ctx.fillCircle(x + Math.floor(rw * 0.18),
                   y + j * (rh + gap) + Math.floor(rh / 2),
                   dotR);
  }
};
