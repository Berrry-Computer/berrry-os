// A little console: screen with a ">" prompt over a d-pad and two buttons.
module.exports = function (ctx, env) {
  var w = env.w, h = env.h, u = Math.min(w, h) / 24, lw = Math.max(2, Math.round(u * 1.2));
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(lw);
  ctx.strokeRect(Math.round(u * 2), Math.round(u * 3), Math.round(u * 20), Math.round(u * 18));
  ctx.fillRect(Math.round(u * 4), Math.round(u * 5), Math.round(u * 16), Math.round(u * 8));
  ctx.setColor(THEME.bg);
  ctx.fillPolygon([u * 6, u * 6.5, u * 9, u * 9, u * 6, u * 11.5, u * 6, u * 10.3, u * 7.6, u * 9, u * 6, u * 7.7]);
  ctx.fillRect(Math.round(u * 10), Math.round(u * 10.5), Math.round(u * 4), Math.round(u * 1.2));
  ctx.setColor(THEME.ink);
  ctx.fillRect(Math.round(u * 5), Math.round(u * 16), Math.round(u * 5), Math.round(u * 1.6));
  ctx.fillRect(Math.round(u * 6.7), Math.round(u * 14.3), Math.round(u * 1.6), Math.round(u * 5));
  ctx.setAntialias(true);
  ctx.fillCircle(u * 15, u * 17.6, u * 1.4);
  ctx.fillCircle(u * 18.2, u * 15.8, u * 1.4);
  ctx.setAntialias(false);
  ctx.setLineWidth(1);
};
