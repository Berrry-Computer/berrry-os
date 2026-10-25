// A presentation screen on a tripod, with a play triangle on the slide.
// Whole-pixel coordinates and clean slopes (1:1 legs, 1:2 triangle) so the
// diagonals step evenly on a 1-bit panel.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2);
  var sw = Math.floor(s * 0.36) * 2, sh = Math.floor(s * 0.46);
  var x = cx - sw / 2, y = Math.floor(h / 2 - s * 0.36);
  ctx.setColor('#000000');
  // Roller bar, screen, play mark.
  ctx.fillRect(x - t, y - t, sw + t * 2, t * 2);
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, sw, sh);
  var py = y + Math.floor(sh / 2), pb = Math.floor(sh * 0.22);
  var px = cx - pb;
  ctx.fillPolygon([px, py - pb, px + pb * 2, py, px, py + pb]);
  // Tripod: legs at 45 degrees.
  var ly = y + sh, lb = Math.floor(h / 2 + s * 0.38), run = lb - ly;
  ctx.drawLine(cx, ly, cx, lb);
  ctx.drawLine(cx, ly, cx - run, lb);
  ctx.drawLine(cx, ly, cx + run, lb);
  ctx.setLineWidth(1);
};
