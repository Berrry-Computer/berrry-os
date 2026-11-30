// Sheet after an agent wrote the CSV: it added column E with a plain formula
// and filled it. Changed cells are gray; formulas are ordinary (=C2/4), the
// agent just writes them. Preview only.
var M = require('../offhome@full/_mock.js');

var ROWS = [
  ['Lift tickets', 'Activities', '$756', '$189'],
  ['Cabin, 3 nts', 'Lodging', '$1,140', '$285'],
  ['Gas', 'Transport', '$180', '$45'],
  ['Groceries', 'Food', '$310', '$78'],
  ['Chains', 'Transport', '$45', '$11'],
  ['Dinner Fri', 'Food', '$220', '$55'],
  ['Snowshoes', 'Activities', '$60', '$15'],
  ['Total', '', '$2,711', '$678']
];

module.exports = {
  render: function (ctx, env) {
    var W = env.w;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Trip budget', 'Share');
    ctx.setFont(FONT.body, 'bold'); ctx.fillText('D2', PAD, y + 16);
    ctx.setFont(FONT.body, 'mono'); ctx.fillText('=C2/4', PAD + 50, y + 16);
    y += 52; M.rule(ctx, 0, y, W); y += RULE;
    var cols = [PAD, PAD + 170, PAD + 300, PAD + 410, W - PAD], rh = 50;
    var head = ['A Item', 'B Kind', 'C Cost', 'D Each'];
    ctx.setFont(FONT.small, 'bold');
    for (var c = 0; c < 4; c++) ctx.fillText(head[c], cols[c] + 6, y + 14, cols[c + 1] - cols[c] - 10);
    M.mark(ctx, cols[4] - 26, y + 13, 16);
    y += 40; M.rule(ctx, 0, y, W);
    for (var r = 0; r < ROWS.length; r++) {
      var ry = y + RULE + r * rh, row = ROWS[r], last = r === ROWS.length - 1;
      ctx.setColor(M.PROPOSED); ctx.fillRect(cols[3], ry, cols[4] - cols[3], rh - 1);
      ctx.setColor('#000000');
      ctx.setFont(FONT.body, last ? 'bold' : null);
      for (var k = 0; k < 4; k++) ctx.fillText(row[k], cols[k] + 6, ry + (rh - FONT.body) / 2, cols[k + 1] - cols[k] - 10);
      ctx.fillRect(0, ry + rh - 1, W, 1);
    }
    for (var v = 1; v < 4; v++) ctx.fillRect(cols[v], y, 1, ROWS.length * rh + RULE);
    M.changeBar(ctx, y + RULE, ROWS.length * rh);
    M.agentBar(ctx, env, 'Codex added column D', 'just now · 8 cells · =C/4 per person', ['Undo', 'Seen']);
  }
};
