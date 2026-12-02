// Deck: a folder with pages.json for app.pager. The agent wrote slide 4 and
// can drive Present (vibe-data office present board-update --page 4).
// Preview only.
var M = require('../offhome@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Board update', 'Present') + PAD;
    // Current slide, pager-shaped (3:4 like the screen it presents on).
    var sw = W - PAD * 2, sh = Math.round(sw * 0.62);
    ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y, sw, sh); ctx.setLineWidth(1);
    var sx = PAD + 24, sy = y + 22, iw = sw - 48;
    sy = M.para(ctx, 'Pricing', sx, sy, iw, 26, { bold: true }) + 8;
    M.rule(ctx, sx, sy, 80); sy += 18;
    sy = M.para(ctx, '• Free: docs + sheets, local only', sx, sy, iw, FONT.body);
    sy = M.para(ctx, '• Pro $6/mo: ask-anything, decks', sx, sy, iw, FONT.body);
    sy = M.para(ctx, '• Teams: shared folders, comments', sx, sy + 0, iw, FONT.body, { bg: M.PROPOSED }) + 8;
    M.changeBar(ctx, y + 4, sh - 8);
        y += sh + GAP * 2;
    // Thumbnail strip
    var n = 6, tw = (sw - GAP * (n - 1)) / n, th = Math.round(tw * 0.72);
    for (var i = 0; i < n; i++) {
      var tx = PAD + i * (tw + GAP), cur = i === 3;
      ctx.setLineWidth(cur ? 4 : RULE); ctx.strokeRect(tx, y, tw, th); ctx.setLineWidth(1);
      ctx.fillRect(tx + 8, y + 10, tw * 0.55, 6);
      ctx.fillRect(tx + 8, y + 24, tw * 0.7, 3); ctx.fillRect(tx + 8, y + 32, tw * 0.6, 3);
      ctx.setFont(FONT.small, cur ? 'bold' : null);
      ctx.fillText(String(i + 1), tx + tw / 2 - 4, y + th + 4);
    }
    y += th + 34;
    // Speaker notes: written with the slide, shown only to the presenter.
    ctx.setFont(FONT.small, 'bold'); ctx.fillText('NOTES', PAD, y); y += 24;
    M.para(ctx, 'Teams is the upsell; say we have two pilot orgs, not numbers yet.', PAD, y, sw, FONT.body);
    M.agentBar(ctx, env, 'Claude added slide 4', 'from q4-plan.md goal 3 · notes written too', ['Undo', 'Seen']);
  }
};
