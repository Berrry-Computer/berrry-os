// Format matrix for the office deck: what each file type gets on open, on
// edit, and what a save writes. Preview only (app.pager page).
var M = require('../offhome@full/_mock.js');

var ROWS = [
  ['.docx', 'full', 'in place', 'same file'],
  ['.xlsx', 'full', 'in place', 'same file'],
  ['.pptx', 'full', 'text, slides', 'same file'],
  ['.odt .ods', 'full', 'in place', 'same (v2)'],
  ['.doc', 'text + basic', 'read only', 'new .docx'],
  ['.xls', 'cells, formulas', 'read only', 'new .xlsx'],
  ['.ppt', 'text', 'read only', 'new .pptx'],
  ['.md .csv', 'full', 'in place', 'same file']
];

module.exports = {
  render: function (ctx, env) {
    var W = env.w;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Formats') + PAD;
    var cols = [PAD, PAD + 120, PAD + 270, PAD + 410, W - PAD], rh = 54;
    var head = ['File', 'Open', 'Edit', 'Save writes'];
    ctx.setFont(FONT.small, 'bold');
    for (var c = 0; c < 4; c++) ctx.fillText(head[c], cols[c] + 6, y + 6);
    y += 32; M.rule(ctx, PAD, y, W - PAD * 2); y += RULE;
    for (var r = 0; r < ROWS.length; r++) {
      var ry = y + r * rh, row = ROWS[r], old = r >= 4 && r <= 6;
      if (old) { ctx.setColor(M.PROPOSED); ctx.fillRect(PAD, ry, W - PAD * 2, rh - 1); ctx.setColor('#000000'); }
      for (var k = 0; k < 4; k++) {
        ctx.setFont(k === 0 ? FONT.body : FONT.small, k === 0 ? 'bold' : null);
        ctx.fillText(row[k], cols[k] + 6, ry + (rh - (k ? FONT.small : FONT.body)) / 2, cols[k + 1] - cols[k] - 10);
      }
      ctx.fillRect(PAD, ry + rh - 1, W - PAD * 2, 1);
    }
    y += ROWS.length * rh + PAD;
    y = M.para(ctx, 'Gray rows: old binary formats. The original is never overwritten; an edit saves a modern copy beside it.', PAD, y, W - PAD * 2, FONT.body);
    M.para(ctx, 'Anything we cannot show (macros, charts, text boxes) is kept byte for byte.', PAD, y + 8, W - PAD * 2, FONT.body);
  }
};
