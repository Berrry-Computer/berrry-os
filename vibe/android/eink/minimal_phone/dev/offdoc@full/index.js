// Doc after an agent edit: the file changed on disk while it was open, so the
// editor reloads it and marks what is new since you last looked (margin bar,
// gray band; removed text struck). Undo restores the snapshot taken before the
// write; Seen clears the marks. Preview only.
var M = require('../offhome@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Q4 plan', 'Share') + PAD;
    y = M.para(ctx, 'Q4 memo to the board', x, y, w, 26, { bold: true, bg: M.PROPOSED }) + 6;
    M.changeBar(ctx, y - 44, 38);
    y = M.para(ctx, 'We ship Office to the Minimal Phone and the Kindle before the holidays.', x, y, w, FONT.body) + 10;
    var y0 = y;
    y = M.para(ctx, 'There are a lot of different things that we think we could maybe try to do this quarter.', x, y, w, FONT.body, { strike: true });
    y = M.para(ctx, 'Three goals, in order:', x, y + 4, w, FONT.body, { bg: M.PROPOSED, bold: true }) + 10;
    M.changeBar(ctx, y0, y - y0 - 10);
    y = M.para(ctx, '1. Docs that read and edit well on e-ink.', x, y, w, FONT.body);
    y = M.para(ctx, '2. Sheets an agent can fill.', x, y, w, FONT.body);
    y = M.para(ctx, '3. Decks that present in the pager.', x, y, w, FONT.body) + 10;
    var y1 = y;
    y = M.para(ctx, 'Cost: $2,711 trip offsite (Trip budget, C9).', x, y, w, FONT.body, { bg: M.PROPOSED });
    M.changeBar(ctx, y1, y - y1);
    M.agentBar(ctx, env, 'Claude changed 3 blocks', '2 min ago · +14 −6 · snapshot kept', ['Undo', 'Seen']);
  }
};
