// Sheets: a page with a filled header row and a 3x3 grid under it.
module.exports = function (ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var pw = Math.floor(s * 0.74), ph = Math.floor(s * 0.66);
  var px = Math.floor((w - pw) / 2), py = Math.floor((h - ph) / 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(px, py, pw, ph);
  var rh = Math.floor(ph / 4);
  ctx.fillRect(px, py, pw, rh);
  for (var r = 2; r < 4; r++) ctx.fillRect(px, py + r * rh, pw, Math.max(1, t - 1));
  var cw = Math.floor(pw / 3);
  for (var c = 1; c < 3; c++) ctx.fillRect(px + c * cw, py, Math.max(1, t - 1), ph);
  ctx.setLineWidth(1);
};
