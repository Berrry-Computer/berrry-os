// Shake UI direction D: point at it. The screen freezes as a snapshot; tap
// the part you want changed, then say what. The agent gets the tapped region
// and the hit-zone id under it, not just the app name.
module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, bar = 150, ay = PAD + 30;
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    ctx.setFont(FONT.small, 'bold'); ctx.fillText('Tap what to change', PAD, PAD);
    // snapshot of the app
    ctx.setLineWidth(RULE); ctx.strokeRect(PAD, ay, W - PAD * 2, H - bar - ay - GAP);
    ctx.setFont(FONT.title, 'bold'); ctx.fillText('Weather', PAD * 2, ay + PAD);
    ctx.setFont(56, 'bold'); ctx.fillText('14°', PAD * 2, ay + 60);
    ctx.setFont(FONT.body);
    var days = ['Mon 15°', 'Tue 13°', 'Wed 16°', 'Thu 12°'];
    for (var i = 0; i < days.length; i++) ctx.fillText(days[i], PAD * 2, ay + 150 + i * 34);
    // the tapped region, outlined thick + dashed
    ctx.setLineWidth(4); ctx.setLineDash([10, 6]);
    ctx.strokeRect(PAD * 2 - 8, ay + 142, W - PAD * 4 + 16, 4 * 34 + 4);
    ctx.setLineDash([]); ctx.setLineWidth(1);
    ctx.setFont(FONT.small, 'bold'); ctx.fillText('forecast list', W - PAD * 2 - 110, ay + 120);
    var y = H - bar;
    ctx.setFont(FONT.body);
    drawTextField(ctx, env, 'rows bigger, add rain %', PAD, y, W - PAD * 2, 56, 'fld', {}); y += 56 + GAP;
    var bw = Math.floor((W - PAD * 2 - GAP) / 2);
    drawButton(ctx, env, 'Not now', PAD, y, bw, 64, 'no');
    drawButton(ctx, env, 'Edit', PAD + bw + GAP, y, bw, 64, 'go', { filled: true });
  }
};
