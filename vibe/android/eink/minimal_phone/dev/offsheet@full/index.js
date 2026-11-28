// Sheet: column D is an ask-formula. One prompt in the formula bar fills the
// whole column; cells the model is unsure of are boxed for review. Preview only.
var M = require('../offhome@full/_mock.js');

var ROWS = [
  ['Lift tickets', '4 × day', '$756', 'Activities'],
  ['Cabin, 3 nights', 'Airbnb', '$1,140', 'Lodging'],
  ['Gas', '2 cars', '$180', 'Transport'],
  ['Groceries', 'Safeway', '$310', 'Food'],
  ['Chains rental', '', '$45', 'Transport?'],
  ['Dinner Fri', 'Moe\'s', '$220', 'Food'],
  ['Snowshoes', '2 pairs', '$60', 'Activities'],
  ['Total', '', '$2,711', '']
];

module.exports = {
  render: function (ctx, env) {
    var W = env.w;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Trip budget', 'Ask');
    // Formula bar
    ctx.setFont(FONT.body, 'bold'); ctx.fillText('D2', PAD, y + 16);
    ctx.setFont(FONT.body, 'mono');
    ctx.fillText('=ask("category", A2)', PAD + 50, y + 16, W - PAD * 2 - 50);
    y += 52; M.rule(ctx, 0, y, W); y += RULE;
    var cols = [PAD, PAD + 180, PAD + 290, PAD + 390, W - PAD], rh = 50;
    var head = ['A Item', 'B Note', 'C Cost', 'D Kind'];
    ctx.setFont(FONT.small, 'bold');
    for (var c = 0; c < 4; c++) ctx.fillText(head[c], cols[c] + 6, y + 14, cols[c + 1] - cols[c] - 10);
    M.mark(ctx, cols[4] - 26, y + 13, 16);
    y += 40; M.rule(ctx, 0, y, W);
    for (var r = 0; r < ROWS.length; r++) {
      var ry = y + RULE + r * rh, row = ROWS[r];
      var last = r === ROWS.length - 1;
      if (!last && row[3]) { ctx.setColor(M.PROPOSED); ctx.fillRect(cols[3], ry, cols[4] - cols[3], rh - 1); }
      if (row[3] && row[3].slice(-1) === '?') {
        ctx.setColor('#000000'); ctx.setLineWidth(3);
        ctx.strokeRect(cols[3] + 2, ry + 2, cols[4] - cols[3] - 4, rh - 5); ctx.setLineWidth(1);
      }
      ctx.setColor('#000000');
      ctx.setFont(FONT.body, last ? 'bold' : null);
      for (var k = 0; k < 4; k++) ctx.fillText(row[k], cols[k] + 6, ry + (rh - FONT.body) / 2, cols[k + 1] - cols[k] - 10);
      ctx.fillRect(0, ry + rh - 1, W, 1);
    }
    for (var v = 1; v < 4; v++) ctx.fillRect(cols[v], y, 1, ROWS.length * rh + RULE);
    var bar = M.askBar(ctx, env, 'Split total by person…');
    M.proposal(ctx, env, bar - 120 - GAP, 'Filled D2:D8', '7 cells · 1 unsure (D6) · formula kept', 'Undo', 'Keep');
  }
};
