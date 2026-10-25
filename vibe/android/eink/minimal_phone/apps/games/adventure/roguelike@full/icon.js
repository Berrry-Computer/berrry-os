// The @ hero standing in an arched dungeon doorway.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 18));
  var cx = w / 2;
  var dw = s * 0.6, top = h / 2 - s * 0.38, bot = h / 2 + s * 0.38;
  var r = dw / 2, springY = top + r;
  ctx.setColor('#000000');
  // Arch: semicircle on two jambs, plus a threshold.
  ctx.setLineWidth(t);
  ctx.clip(cx - r - t, top - t, dw + t * 2, r + t);
  ctx.drawCircle(cx, springY, r);
  ctx.unclip();
  ctx.fillRect(cx - r - t / 2, springY, t, bot - springY);
  ctx.fillRect(cx + r - t / 2, springY, t, bot - springY);
  ctx.fillRect(cx - r - t * 1.5, bot - t / 2, dw + t * 3, t);
  // The hero.
  var fs = Math.floor(s * 0.36);
  ctx.setFont(fs, 'mono');
  var m = ctx.measureText('@');
  var y = springY - fs * 0.15;
  for (var d = 0; d < Math.max(2, Math.floor(t / 2)); d++) ctx.fillText('@', cx - m.width / 2 + d, y);
  ctx.setLineWidth(1);
};
