// The ask sheet: opened by Ask or by typing into the ask bar. Scope chips say
// what the model can read; the answer is a plan of changes, previewed in place
// before anything is written. Preview only.
var M = require('../offhome@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Q4 plan') + PAD;
    // Doc behind, light gray: it is covered, not content on this screen.
    ctx.setColor('#C8C8C8');
    for (var l = 0; l < 6; l++) ctx.fillRect(PAD, y + l * 26, (W - PAD * 2) * (l % 3 ? 0.9 : 0.6), 10);
    var top = Math.round(H * 0.30);
    ctx.setColor('#000000'); ctx.fillRect(0, top, W, 4);
    ctx.setColor('#FFFFFF'); ctx.fillRect(0, top + 4, W, H - top - 4);
    ctx.setColor('#000000');
    var x = PAD, w = W - PAD * 2; y = top + PAD;
    ctx.setLineWidth(RULE); ctx.beginPath(); ctx.roundRect(x, y, w, 84, 10); ctx.stroke(); ctx.setLineWidth(1);
    M.para(ctx, 'Make this a one-page memo for the board, use numbers from the budget', x + 14, y + 12, w - 28, FONT.body, { bold: true });
    y += 84 + GAP * 2;
    var cx = M.chip(ctx, 'Selection', x, y, false);
    cx = M.chip(ctx, 'This doc', cx, y, true);
    cx = M.chip(ctx, '+ Trip budget', cx, y, true);
    M.chip(ctx, '+ file', cx, y, false);
    y += 36 + PAD;
    M.aiText(ctx, 'PLAN · 4 changes', x, y, FONT.small, w, true); y += 26;
    var steps = ['Retitle: "Q4 memo to the board"', 'Cut intro to 2 sentences',
                 'Add table: cost by kind (from Trip budget D)', 'Move goals 2-3 under "Asks"'];
    for (var i = 0; i < steps.length; i++) y = M.para(ctx, (i + 1) + '. ' + steps[i], x, y, w, FONT.body) + 2;
    var ky = H - M.K - PAD, kw = (w - GAP) / 2;
    M.key(ctx, 'Cancel', x, ky, kw);
    M.key(ctx, 'Preview changes', x + kw + GAP, ky, kw, M.K, true);
  }
};
