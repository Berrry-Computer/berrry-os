// Sheet app, Detail view: one row's fields, a formula column read-only,
// and the manifest's actions as big keys (-1 / +1 write the Qty cell).
var M = require('../offhome@full/_mock.js');

var F = [['Name', 'Olive oil'], ['Category', 'Pantry'], ['Where', 'Shelf B'], ['Qty', '1'], ['Min', '2'], ['Unit price', '$9.50'], ['Value', '$9.50', 'formula'], ['Last bought', 'Nov 12, 2026']];

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Olive oil', 'Edit') + PAD;
    F.forEach(function (f) {
      ctx.setFont(FONT.small, 'bold'); ctx.fillText(f[0].toUpperCase() + (f[2] ? '  (=Qty*Unit price)' : ''), x, y);
      ctx.setFont(FONT.title, f[0] === 'Qty' ? 'bold' : null); ctx.fillText(f[1], x, y + 20, w);
      y += 58;
      M.rule(ctx, x, y - 8, w);
    });
    var kw = (w - GAP * 2) / 3, ky = env.h - 80;
    M.key(ctx, '−1', x, ky, kw, 64);
    M.key(ctx, '+1', x + kw + GAP, ky, kw, 64);
    M.key(ctx, 'Bought', x + (kw + GAP) * 2, ky, kw, 64, true);
  }
};
