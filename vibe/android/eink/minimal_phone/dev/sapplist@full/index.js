// Sheet app, List view: one card per row of the Items sheet, grouped by
// Category, sorted by Qty; a row under its Min shows a flag. Preview only.
var M = require('../offhome@full/_mock.js');

var ROWS = [
  ['Pantry', [['Rice', '12 bags', 'Shelf A'], ['Olive oil', '1 bottle', 'Shelf B', true], ['Coffee', '3 bags', 'Shelf A']]],
  ['Garage', [['AA batteries', '2 packs', 'Bin 4', true], ['Light bulbs', '9', 'Bin 2']]]
];

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Home stock', '+ Item') + GAP;
    var cx = M.chip(ctx, 'All', x, y, true);
    cx = M.chip(ctx, 'Low', cx, y, false);
    M.chip(ctx, 'Sort: Qty', cx, y, false);
    y += 36 + GAP;
    ROWS.forEach(function (g) {
      ctx.setFont(FONT.small, 'bold'); ctx.fillText(g[0].toUpperCase(), x, y + 6); y += 30;
      g[1].forEach(function (r) {
        ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, 66); ctx.setLineWidth(1);
        ctx.setFont(FONT.body, 'bold'); ctx.fillText(r[0], x + 14, y + 10, w - 160);
        ctx.setFont(FONT.small); ctx.fillText(r[2], x + 14, y + 38);
        ctx.setFont(FONT.body, r[3] ? 'bold' : null);
        var q = r[1], qw = ctx.measureText(q).width;
        ctx.fillText(q, x + w - 14 - qw, y + 10);
        if (r[3]) { ctx.fillRoundRect(x + w - 70, y + 36, 56, 22, 4); ctx.setColor('#FFFFFF'); ctx.setFont(FONT.small, 'bold'); ctx.fillText('LOW', x + w - 60, y + 40); ctx.setColor('#000000'); }
        y += 66 + GAP;
      });
    });
    ctx.setFont(FONT.small);
    ctx.fillText('Items sheet · 5 rows · Home stock.xlsx', x, env.h - 40);
  }
};
