// Selection to agent: select in any Office app, tap Ask Claude; the terminal
// gets a file:line reference typed into its prompt, nothing else. The app
// also publishes the selection, so "this" works from a fresh session too.
// Preview only.
var M = require('../offhome@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Lease notes') + PAD;
    y = M.para(ctx, 'Lease notes', x, y, w, 26, { bold: true }) + 6;
    y = M.para(ctx, 'Move-in Dec 1. Keys from the office on 3rd St.', x, y, w, FONT.body) + 10;
    // Selected lines: inverted.
    var sy = y, lines = ['Tenant pays water and trash; landlord', 'pays gas. Pets need written OK and a', '$500 deposit, refundable.'];
    ctx.setFont(FONT.body);
    ctx.setColor('#000000'); ctx.fillRect(x - 4, sy - 2, w + 8, lines.length * 26 + 4);
    ctx.setColor('#FFFFFF');
    for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x, sy + i * 26);
    ctx.setColor('#000000');
    y = sy + lines.length * 26 + 16;
    // Selection menu
    var kw = (w - GAP * 2) / 3;
    M.key(ctx, 'Copy', x, y, kw, 56);
    M.key(ctx, 'Ask Claude', x + kw + GAP, y, kw, 56, true);
    M.key(ctx, 'Ask Codex', x + (kw + GAP) * 2, y, kw, 56);
    y += 56 + PAD * 2;
    ctx.setFont(FONT.small, 'bold'); ctx.fillText('TYPED INTO THE CLAUDE TAB', x, y); y += 26;
    ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, 64); ctx.setLineWidth(1);
    ctx.setFont(FONT.body, 'mono');
    ctx.fillText('> @office/lease-notes.md:5-7 ', x + 12, y + 20, w - 24);
    ctx.fillRect(x + 12 + ctx.measureText('> @office/lease-notes.md:5-7 ').width, y + 18, 10, 22);
    y += 64 + PAD;
    M.para(ctx, 'You finish the sentence: "is the pet deposit normal for SF?"', x, y, w, FONT.body);
  }
};
