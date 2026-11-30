// Sheet app, Form view: + Expense appends a row. Field kinds come from the
// sheet: a number column gets a number field, a validation list becomes
// chips, a date column defaults to today, TRUE/FALSE is a toggle.
var M = require('../offhome@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'New expense') + PAD;
    function label(t) { ctx.setFont(FONT.small, 'bold'); ctx.fillText(t, x, y); y += 22; }
    function field(t, h) { ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h || 52); ctx.setLineWidth(1); ctx.setFont(FONT.title); ctx.fillText(t, x + 14, y + ((h || 52) - FONT.title) / 2); y += (h || 52) + PAD; }
    label('AMOUNT'); field('$ 42.80');
    label('CATEGORY  (from the sheet\'s validation list)');
    var cx = x;
    ['Food', 'Gas', 'Fun', 'Home', 'Other'].forEach(function (c, i) { cx = M.chip(ctx, c, cx, y, i === 0); });
    y += 36 + PAD;
    label('DATE'); field('Today, Nov 30');
    label('NOTE'); field('Groceries for the trip');
    label('SHARED');
    ctx.setLineWidth(RULE); ctx.strokeRect(x, y, 64, 34); ctx.setLineWidth(1); ctx.fillRect(x + 32, y + 4, 28, 26);
    ctx.setFont(FONT.body); ctx.fillText('Yes', x + 78, y + 6);
    M.key(ctx, 'Add row', x, env.h - 80, w, 64, true);
  }
};
