// QR glyph: three finder squares + a few data modules.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.floor(Math.min(w, h) * 0.62);
  var m = Math.max(2, Math.floor(s / 7));          // module size; 7x7 grid
  s = m * 7;
  var x0 = Math.floor((w - s) / 2), y0 = Math.floor((h - s) / 2);
  ctx.setColor('#000000');
  function finder(cx, cy) {
    ctx.fillRect(cx, cy, m * 3, m * 3);
    ctx.setColor('#ffffff'); ctx.fillRect(cx + m * 0.6, cy + m * 0.6, m * 1.8, m * 1.8);
    ctx.setColor('#000000'); ctx.fillRect(cx + m, cy + m, m, m);
  }
  finder(x0, y0);
  finder(x0 + m * 4, y0);
  finder(x0, y0 + m * 4);
  var dots = [[4, 4], [6, 4], [5, 5], [4, 6], [6, 6]];
  for (var i = 0; i < dots.length; i++) ctx.fillRect(x0 + dots[i][0] * m, y0 + dots[i][1] * m, m, m);
};
