// Office home: plain files in vibe/data/office, newest first. Rows an agent
// touched say so; the strip at the bottom is live while one is writing.
// Preview only (app.pager page).
var M = require('./_mock.js');

var FILES = [
  { kind: 'D', name: 'Q4 plan', sub: 'q4-plan.md · Claude, 2 min ago', agent: true },
  { kind: 'S', name: 'Trip budget', sub: 'trip-budget.csv · you, yesterday' },
  { kind: 'P', name: 'Board update', sub: 'board-update/ · 7 slides · Codex, Mon', agent: true },
  { kind: 'D', name: 'Lease notes', sub: 'lease-notes.md · you, Nov 20' }
];

module.exports = {
  render: function (ctx, env) {
    var W = env.w;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Office') + PAD;
    var tw = (W - PAD * 2 - GAP * 2) / 3, kinds = ['Doc', 'Sheet', 'Deck'];
    for (var i = 0; i < 3; i++) M.key(ctx, '+ ' + kinds[i], PAD + i * (tw + GAP), y, tw, 72);
    y += 72 + PAD;
    ctx.setFont(FONT.small, 'bold');
    ctx.fillText('vibe/data/office', PAD, y); y += 26;
    for (var r = 0; r < FILES.length; r++) {
      var it = FILES[r];
      ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y + 10, 48, 56); ctx.setLineWidth(1);
      ctx.setFont(FONT.title, 'bold'); ctx.fillText(it.kind, PAD + 16, y + 26);
      ctx.setFont(FONT.body, 'bold'); ctx.fillText(it.name, PAD + 68, y + 14, W - PAD * 2 - 68);
      ctx.setFont(FONT.small); ctx.fillText(it.sub, PAD + 68, y + 42, W - PAD * 2 - 90);
      if (it.agent) M.mark(ctx, W - PAD - 18, y + 16, 18);
      y += 76;
      if (r < FILES.length - 1) M.rule(ctx, PAD + 68, y, W - PAD * 2 - 68);
    }
    M.agentBar(ctx, env, 'Claude is writing', 'board-update/pages.json · slide 4 of 8');
  }
};
