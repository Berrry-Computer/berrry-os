// Sheet apps: a card stack over a grid -- a list made from a sheet.
module.exports = function (ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h), t = Math.max(2, Math.floor(s / 25));
  var cw = Math.floor(s * 0.7), ch = Math.floor(s * 0.18), x = Math.floor((w - cw) / 2), y = Math.floor((h - s * 0.7) / 2);
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);
  for (var i = 0; i < 3; i++) {
    var cy = y + i * Math.floor(ch * 1.35);
    ctx.strokeRect(x, cy, cw, ch);
    ctx.fillRect(x + Math.floor(cw * 0.1), cy + Math.floor(ch * 0.35), Math.floor(cw * (i === 1 ? 0.45 : 0.6)), t * 2);
    ctx.fillRect(x + cw - Math.floor(cw * 0.2), cy + Math.floor(ch * 0.35), Math.floor(cw * 0.1), t * 2);
  }
  ctx.setLineWidth(1);
};
