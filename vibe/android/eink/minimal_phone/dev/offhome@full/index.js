// Office home: ask first, files second. The ask bar makes any of the three
// kinds; the tiles are the manual way in. Preview only (app.pager page).
var M = require('./_mock.js');

var RECENT = [
  { kind: 'D', name: 'Q4 plan', sub: 'Doc · 2h ago · 3 AI edits kept' },
  { kind: 'S', name: 'Trip budget', sub: 'Sheet · yesterday · 41 rows' },
  { kind: 'P', name: 'Board update', sub: 'Deck · Mon · 7 slides' },
  { kind: 'D', name: 'Lease notes', sub: 'Doc · Nov 20' }
];

module.exports = {
  render: function (ctx, env) {
    var W = env.w;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Office') + PAD;
    M.para(ctx, 'What are we making?', PAD, y, W - PAD * 2, FONT.title, { bold: true });
    y += 44;
    var tw = (W - PAD * 2 - GAP * 2) / 3, kinds = ['Doc', 'Sheet', 'Deck'];
    for (var i = 0; i < 3; i++) M.key(ctx, '+ ' + kinds[i], PAD + i * (tw + GAP), y, tw, 72);
    y += 72 + PAD;
    ctx.setFont(FONT.small, 'bold');
    ctx.fillText('RECENT', PAD, y); y += 26;
    for (var r = 0; r < RECENT.length; r++) {
      var it = RECENT[r];
      ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y + 10, 48, 56); ctx.setLineWidth(1);
      ctx.setFont(FONT.title, 'bold'); ctx.fillText(it.kind, PAD + 16, y + 26);
      ctx.setFont(FONT.body, 'bold'); ctx.fillText(it.name, PAD + 68, y + 14, W - PAD * 2 - 68);
      ctx.setFont(FONT.small); ctx.fillText(it.sub, PAD + 68, y + 42, W - PAD * 2 - 68);
      y += 76;
      if (r < RECENT.length - 1) M.rule(ctx, PAD + 68, y, W - PAD * 2 - 68);
    }
    M.askBar(ctx, env, 'Budget for Tahoe trip, 4 people…', true);
  }
};
