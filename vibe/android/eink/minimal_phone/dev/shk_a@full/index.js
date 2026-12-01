// Shake UI direction A: quick-intent chips. One tap picks what kind of change,
// so most edits start without typing on the e-ink keyboard.
module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2, y = PAD;
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    ctx.setFont(FONT.title, 'bold'); ctx.fillText('Change Weather?', x, y); y += FONT.title + 6;
    ctx.setFont(FONT.small); ctx.fillText('Pick one, or type below', x, y); y += FONT.small + PAD;
    var chips = ['Fix the layout', 'Change the text', 'Add a feature', 'Something broke'];
    var bh = 64, cw = Math.floor((w - GAP) / 2);
    for (var i = 0; i < chips.length; i++) {
      var cx = x + (i % 2) * (cw + GAP), cy = y + Math.floor(i / 2) * (bh + GAP);
      drawButton(ctx, env, chips[i], cx, cy, cw, bh, 'chip' + i);
    }
    y += 2 * (bh + GAP) + GAP;
    drawTextField(ctx, env, '', x, y, w, 56, 'fld', { placeholder: 'Or say it…' });
    y += 56 + PAD;
    drawButton(ctx, env, 'Not now', x, y, cw, bh, 'no');
    drawButton(ctx, env, 'Edit', x + cw + GAP, y, cw, bh, 'go', { filled: true });
  }
};
