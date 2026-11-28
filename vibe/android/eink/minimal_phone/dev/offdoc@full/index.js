// Doc editor with one AI proposal in place: the old sentence struck through,
// the new one on a gray band, Reject / Accept below. Nothing changes the file
// until Accept. Preview only.
var M = require('../offhome@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Q4 plan', 'Ask') + PAD;
    y = M.para(ctx, 'Q4 plan', x, y, w, 26, { bold: true }) + 6;
    y = M.para(ctx, 'We ship the office suite to the Minimal Phone and the Kindle before the holidays.', x, y, w, FONT.body) + 10;
    M.mark(ctx, 1, y + 3, 15);
    y = M.para(ctx, 'There are a lot of different things that we think we could maybe try to do in this quarter, depending on time.', x, y, w, FONT.body, { strike: true });
    y = M.para(ctx, 'Three goals, in order:', x, y + 4, w, FONT.body, { bg: M.PROPOSED, bold: true }) + 10;
    y = M.para(ctx, '1. Docs that read and edit well on e-ink.', x, y, w, FONT.body);
    y = M.para(ctx, '2. Sheets with ask-formulas.', x, y, w, FONT.body);
    y = M.para(ctx, '3. Decks that present in the pager.', x, y, w, FONT.body);
    var bar = M.askBar(ctx, env, 'Ask about this doc…');
    M.proposal(ctx, env, bar - 120 - GAP, 'Tighten the intro', '1 of 3 changes · −19 words', 'Skip', 'Accept');
  }
};
