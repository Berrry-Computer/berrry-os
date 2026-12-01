// Shake UI mockup v3 (static design preview). Two steps:
//   step=mark     the frozen app full screen, marks drawn at real size,
//                 a slim bar: Cancel / hint / Undo / Next
//   step=confirm  the marked app stays on top, a sheet below: app card,
//                 what to change, Cancel / Edit
// params: step, marked=1 (show marks)
function mockWeather(ctx, W) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.back); ctx.fillText('‹ Back', PAD, PAD);
  ctx.setFont(FONT.title, 'bold'); ctx.fillText('Weather', (W - ctx.measureText('Weather').width) / 2, PAD - 2);
  ctx.fillRect(PAD, PAD + 36, W - PAD * 2, RULE);
  ctx.setFont(FONT.body); ctx.fillText('Los Angeles', PAD, 80);
  ctx.setFont(96, 'bold'); ctx.fillText('14°', PAD, 110);
  ctx.setFont(FONT.body); ctx.fillText('Cloudy · H 17 L 9 · wind 8 km/h', PAD, 230);
  var days = ['Mon   15°   rain 10%', 'Tue   13°   rain 60%', 'Wed   16°   sun', 'Thu   12°   cloud', 'Fri   14°   sun'];
  for (var i = 0; i < days.length; i++) {
    ctx.fillText(days[i], PAD, 290 + i * 56);
    ctx.fillRect(PAD, 326 + i * 56, W - PAD * 2, 1);
  }
}
function mark(ctx, n, x, y, w, h) {
  ctx.setColor('#FFFFFF'); ctx.setLineWidth(7); ctx.strokeRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(4); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  ctx.setFont(FONT.body, 'bold');
  var tw = ctx.measureText(n).width;
  ctx.fillRect(x - 2, y - 2, tw + 14, FONT.body + 10);
  ctx.setColor('#FFFFFF'); ctx.fillText(n, x + 5, y + 3); ctx.setColor('#000000');
}
function marks(ctx, W) {
  mark(ctx, '1', 12, 274, W - 24, 288);
  mark(ctx, '2', 12, 100, 190, 120);
}
module.exports = {
  render: function (ctx, env) {
    var p = env.params || {}, W = env.w, H = env.h, marked = p.marked === '1';
    ctx.clear('#FFFFFF');
    mockWeather(ctx, W);
    if (marked) marks(ctx, W);

    if (p.step !== 'confirm') {
      // slim bar on top of the frozen app; the rest of the screen is canvas
      var bh = 64, by = H - bh;
      ctx.setColor('#000000'); ctx.fillRect(0, by - RULE, W, bh + RULE);
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, by, W, bh);
      ctx.setColor('#000000');
      var bw = 96;
      drawButton(ctx, env, 'Exit', GAP, by + GAP, 72, bh - GAP * 2, 'cancel');
      ctx.setFont(FONT.small, 'bold');
      var hint = marked ? '2 marked · tap mark to remove' : 'Tap or drag what to change';
      ctx.fillText(hint, GAP + 72 + GAP + 4, by + (bh - FONT.small) / 2, W - (72 + bw * 2 + GAP * 5));
      if (marked) drawButton(ctx, env, 'Undo', W - GAP * 2 - bw * 2, by + GAP, bw, bh - GAP * 2, 'undo');
      drawButton(ctx, env, 'Next ›', W - GAP - bw, by + GAP, bw, bh - GAP * 2, 'next', { filled: true });
      // a frozen-screen tag so it is not mistaken for the live app
      ctx.setFont(FONT.small, 'bold');
      var tag = 'MARKING', tw = ctx.measureText(tag).width;
      ctx.fillRect(W - PAD - tw - 16, 76, tw + 16, FONT.small + 10);
      ctx.setColor('#FFFFFF'); ctx.fillText(tag, W - PAD - tw - 8, 81); ctx.setColor('#000000');
      return;
    }

    // confirm sheet over the lower part
    var sh = Math.round(H * 0.5), sy = H - sh, y = sy + PAD;
    ctx.setColor('#FFFFFF'); ctx.fillRect(0, sy, W, sh);
    ctx.setColor('#000000'); ctx.fillRect(0, sy, W, RULE * 2);
    var ic = 64;
    ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y, ic, ic); ctx.setLineWidth(1);
    ctx.drawCircle(PAD + ic / 2, y + ic / 2, 12);
    for (var a = 0; a < 8; a++) { var r = a * Math.PI / 4; ctx.drawLine(PAD + ic / 2 + Math.cos(r) * 18, y + ic / 2 + Math.sin(r) * 18, PAD + ic / 2 + Math.cos(r) * 24, y + ic / 2 + Math.sin(r) * 24); }
    var tx = PAD + ic + GAP + 4, tw2 = W - tx - PAD;
    ctx.setFont(FONT.body, 'bold'); ctx.fillText('Edit Weather', tx, y);
    ctx.setFont(FONT.small);
    ctx.fillText('Forecast for your location and saved cities.', tx, y + 26, tw2);
    ctx.fillText('apps/internet/weather@full · 4 files · edited 2 d ago', tx, y + 46, tw2);
    y += ic + PAD;
    ctx.setFont(FONT.small, 'bold');
    ctx.fillText(marked ? '2 areas marked' : 'Nothing marked', PAD, y + 12);
    drawButton(ctx, env, marked ? '‹ Re-mark' : '‹ Mark', W - PAD - 130, y, 130, 40, 'remark');
    y += 40 + GAP;
    var bh2 = 56;
    ctx.setFont(FONT.body);
    drawTextField(ctx, env, marked ? '1: bigger rows + rain %, 2: add feels-like' : '', PAD, y, W - PAD * 2, bh2, 'fld',
                  { placeholder: 'What to change? (optional)' });
    y += bh2 + GAP;
    var bw2 = Math.floor((W - PAD * 2 - GAP) / 2);
    drawButton(ctx, env, 'Cancel', PAD, y, bw2, bh2, 'cancel');
    drawButton(ctx, env, 'Edit with Claude', PAD + bw2 + GAP, y, bw2, bh2, 'edit', { filled: true });
  }
};
