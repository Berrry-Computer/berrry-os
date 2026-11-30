// Sheet app, Board view: rows as cards in columns of a choice field
// (Status); a tap on a card's arrow moves it (writes the Status cell).
var M = require('../offhome@full/_mock.js');

var COLS = [['To read', ['Piranesi', 'The Overstory']], ['Reading', ['Middlemarch']], ['Done', ['Klara and the Sun', 'Hamnet']]];

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Reading list', '+ Book') + PAD;
    var cw = (W - PAD * 2 - GAP * 2) / 3;
    COLS.forEach(function (c, i) {
      var cx = x + i * (cw + GAP), cy = y;
      ctx.setFont(FONT.small, 'bold'); ctx.fillText(c[0].toUpperCase() + '  ' + c[1].length, cx, cy); cy += 26;
      ctx.fillRect(cx, cy, cw, RULE); cy += GAP * 2;
      c[1].forEach(function (b) {
        ctx.setLineWidth(RULE); ctx.strokeRect(cx, cy, cw, 96); ctx.setLineWidth(1);
        M.para(ctx, b, cx + 10, cy + 10, cw - 20, FONT.body, { bold: true });
        if (i < 2) { ctx.setFont(FONT.title, 'bold'); ctx.fillText('→', cx + cw - 30, cy + 62); }
        cy += 96 + GAP;
      });
    });
    ctx.setFont(FONT.small);
    ctx.fillText('Books sheet · Status column · Reading list.csv', x, env.h - 40);
  }
};
