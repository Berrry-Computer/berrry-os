// 2x2 app tiles, one with a "+" — the drawer of everything else installed.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var tile = Math.floor(s * 0.3), gap = Math.floor(s * 0.08);
  var x0 = Math.floor((w - tile * 2 - gap) / 2), y0 = Math.floor((h - tile * 2 - gap) / 2);
  var r = Math.max(2, Math.floor(tile * 0.22));
  ctx.setColor('#000000');
  for (var i = 0; i < 4; i++) {
    var x = x0 + (i % 2) * (tile + gap), y = y0 + Math.floor(i / 2) * (tile + gap);
    if (i === 3) {
      var c = Math.floor(tile / 2), a = Math.floor(tile * 0.32);
      ctx.fillRect(x + c - Math.floor(t / 2), y + c - a, t, a * 2);
      ctx.fillRect(x + c - a, y + c - Math.floor(t / 2), a * 2, t);
      continue;
    }
    ctx.fillRoundRect(x, y, tile, tile, r);
    if (i === 0) {
      ctx.setColor('#ffffff');
      ctx.fillRoundRect(x + t, y + t, tile - t * 2, tile - t * 2, Math.max(1, r - t));
      ctx.setColor('#000000');
    }
  }
};
