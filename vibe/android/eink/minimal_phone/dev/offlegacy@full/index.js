// An old binary .xls opened: readable, not editable in place. One key makes a
// modern copy; what we parse but cannot draw is listed as kept, so nobody
// thinks it was lost. Preview only.
var M = require('../offhome@full/_mock.js');

var ROWS = [
  ['Rent', '$1,450', '$1,450', '$1,500'],
  ['Power', '$62', '$71', '$88'],
  ['Phone', '$45', '$45', '$45'],
  ['Food', '$410', '$388', '$432'],
  ['Total', '$1,967', '$1,954', '$2,065']
];

module.exports = {
  render: function (ctx, env) {
    var W = env.w;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Expenses 2009.xls');
    // Old-format banner
    ctx.setColor(M.PROPOSED); ctx.fillRect(0, y, W, 112); ctx.setColor('#000000');
    ctx.setFont(FONT.body, 'bold'); ctx.fillText('Old Excel file (97-2003)', PAD, y + 14);
    ctx.setFont(FONT.small); ctx.fillText('Read only. Saving makes a new .xlsx.', PAD, y + 42);
    M.key(ctx, 'Save as .xlsx', W - PAD - 190, y + 54, 190, 48, true);
    y += 112; M.rule(ctx, 0, y, W); y += RULE;
    var cols = [PAD, PAD + 150, PAD + 290, PAD + 420, W - PAD], rh = 50;
    var head = ['A', 'B Jan', 'C Feb', 'D Mar'];
    ctx.setFont(FONT.small, 'bold');
    for (var c = 0; c < 4; c++) ctx.fillText(head[c], cols[c] + 6, y + 12);
    y += 38; M.rule(ctx, 0, y, W);
    for (var r = 0; r < ROWS.length; r++) {
      var ry = y + RULE + r * rh, last = r === ROWS.length - 1;
      ctx.setFont(FONT.body, last ? 'bold' : null);
      for (var k = 0; k < 4; k++) ctx.fillText(ROWS[r][k], cols[k] + 6, ry + (rh - FONT.body) / 2);
      ctx.fillRect(0, ry + rh - 1, W, 1);
    }
    for (var v = 1; v < 4; v++) ctx.fillRect(cols[v], y, 1, ROWS.length * rh + RULE);
    y += ROWS.length * rh + PAD;
    ctx.setFont(FONT.small); ctx.fillText('B6  =SUM(B2:B5)', PAD, y); y += 34;
    M.rule(ctx, PAD, y, W - PAD * 2); y += PAD;
    ctx.setFont(FONT.small, 'bold'); ctx.fillText('IN THE ORIGINAL, NOT SHOWN', PAD, y); y += 26;
    M.para(ctx, '1 chart · 1 VBA macro module. The .xls stays as is.', PAD, y, W - PAD * 2, FONT.body);
  }
};
