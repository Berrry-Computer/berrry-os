// Shake UI direction B: bottom sheet over the app. The app stays visible on
// top so it is obvious what will be edited; the sheet closes itself after
// 8 s untouched (a pocket shake costs nothing).
module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, sh = Math.round(H * 0.46), sy = H - sh;
    ctx.clear('#FFFFFF');
    ctx.setColor('#DDDDDD'); ctx.fillRect(0, 0, W, sy);   // dimmed app, decoration only
    ctx.setColor('#000000');
    // the app underneath (mock weather), dimmed with a light gray
    ctx.setFont(FONT.title, 'bold'); ctx.fillText('Weather', PAD, PAD);
    ctx.setFont(64, 'bold'); ctx.fillText('14°', PAD, PAD + 50);
    ctx.setFont(FONT.body); ctx.fillText('Cloudy · H 17 L 9', PAD, PAD + 130);
    for (var i = 0; i < 4; i++) ctx.fillText(['Mon 15°', 'Tue 13°', 'Wed 16°', 'Thu 12°'][i], PAD, PAD + 180 + i * 32);
    ctx.setColor('#FFFFFF'); ctx.fillRect(0, sy, W, sh);
    ctx.setColor('#000000'); ctx.fillRect(0, sy, W, RULE * 2);
    var y = sy + PAD;
    ctx.setFont(FONT.title, 'bold'); ctx.fillText('Edit this app with Claude?', PAD, y); y += FONT.title + GAP;
    drawTextField(ctx, env, '', PAD, y, W - PAD * 2, 56, 'fld', { placeholder: 'What to change? (optional)' }); y += 56 + GAP;
    var bw = Math.floor((W - PAD * 2 - GAP) / 2);
    drawButton(ctx, env, 'Not now', PAD, y, bw, 64, 'no');
    drawButton(ctx, env, 'Edit', PAD + bw + GAP, y, bw, 64, 'go', { filled: true });
    y += 64 + GAP;
    ctx.setFont(FONT.small); ctx.fillText('Closes by itself in 8 s', PAD, y);
  }
};
