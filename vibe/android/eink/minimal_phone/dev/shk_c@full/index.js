// Shake UI direction C: continue or start. If an agent session already worked
// on this app, offer to pick it up instead of starting cold every time.
module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2, y = PAD;
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    ctx.setFont(FONT.title, 'bold'); ctx.fillText('Edit Weather', x, y); y += FONT.title + PAD;
    function row(title, sub, id, filled) {
      var h = 84;
      if (filled) { ctx.fillRect(x, y, w, h); ctx.setColor('#FFFFFF'); }
      else { ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1); }
      ctx.setFont(FONT.body, 'bold'); ctx.fillText(title, x + PAD, y + 16, w - PAD * 2);
      ctx.setFont(FONT.small); ctx.fillText(sub, x + PAD, y + 48, w - PAD * 2);
      ctx.setColor('#000000'); env.hitZone(x, y, w, h, id); y += h + GAP;
    }
    row('Continue last session', '2 h ago · "make the forecast rows bigger"', 'resume', true);
    row('New session', 'Start fresh on this app', 'new');
    y += GAP;
    drawTextField(ctx, env, '', x, y, w, 56, 'fld', { placeholder: 'What to change? (optional)' }); y += 56 + PAD;
    ctx.setFont(FONT.small); ctx.fillText('Agent:  [Claude]   Codex', x, y); y += FONT.small + PAD;
    drawButton(ctx, env, 'Not now', x, y, w, 60, 'no');
  }
};
