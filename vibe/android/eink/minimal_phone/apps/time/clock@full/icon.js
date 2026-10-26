// Clock face with fixed 10:10-style hands. The hands are exact 1:2 slopes on
// whole pixels and mirror about the face's centre column, so the V steps
// evenly and symmetrically on a 1-bit panel.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var r = Math.floor(s * 0.34);
  // drawCircle is centred on pixel (cx, cy); centre the strokes there too
  // (odd widths already are).
  var e = (t & 1) ? 0 : 0.5;

  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.drawCircle(cx, cy, r);

  // 12 o'clock tick (small notch at top)
  ctx.drawLine(cx + e, cy - r + 1, cx + e, cy - r + Math.floor(r * 0.18));

  // Minute hand up-right, hour hand up-left (shorter): run:rise = 1:2.
  var mk = Math.round(r * 0.78 / Math.sqrt(5));
  var hk = Math.round(r * 0.55 / Math.sqrt(5));
  ctx.drawLine(cx + e, cy + e, cx + mk + e, cy - 2 * mk + e);
  ctx.drawLine(cx + e, cy + e, cx - hk + e, cy - 2 * hk + e);
  ctx.setLineWidth(1);

  ctx.fillCircle(cx, cy, t + 1);
};
