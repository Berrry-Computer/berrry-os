// A presentation screen on a tripod, with a play triangle on the slide.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 18));
  var cx = w / 2;
  var sw = s * 0.72, sh = s * 0.46;
  var x = cx - sw / 2, y = h / 2 - s * 0.36;
  ctx.setColor('#000000');
  // Roller bar, screen, play mark.
  ctx.fillRect(x - t, y - t, sw + t * 2, t * 2);
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, sw, sh);
  var py = y + sh / 2, pr = sh * 0.24;
  ctx.fillPolygon([cx - pr * 0.7, py - pr, cx + pr, py, cx - pr * 0.7, py + pr]);
  // Tripod.
  var ly = y + sh, lb = h / 2 + s * 0.38;
  ctx.drawLine(cx, ly, cx, lb);
  ctx.drawLine(cx, ly, cx - s * 0.22, lb);
  ctx.drawLine(cx, ly, cx + s * 0.22, lb);
  ctx.setLineWidth(1);
};
