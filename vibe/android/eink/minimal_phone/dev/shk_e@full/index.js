// Shake UI mockup E: app card + mark-up snapshot (static design preview).
// params: marked=1 shows two marks and typed text.
function mockWeather(ctx, x, y, w, h) {
  var s = w / 600;
  ctx.setColor('#000000');
  ctx.setFont(Math.max(10, Math.round(22 * s)), 'bold'); ctx.fillText('Weather', x + 20 * s, y + 20 * s);
  ctx.setFont(Math.max(14, Math.round(90 * s)), 'bold'); ctx.fillText('14°', x + 20 * s, y + 80 * s);
  ctx.setFont(Math.max(10, Math.round(20 * s)));
  ctx.fillText('Cloudy · H 17 L 9', x + 20 * s, y + 200 * s);
  var days = ['Mon  15°  rain 10%', 'Tue  13°  rain 60%', 'Wed  16°  sun', 'Thu  12°  cloud', 'Fri  14°  sun'];
  for (var i = 0; i < days.length; i++) {
    ctx.fillText(days[i], x + 20 * s, y + (300 + i * 60) * s);
    ctx.fillRect(x + 20 * s, y + (330 + i * 60) * s, w - 40 * s, 1);
  }
}
function mark(ctx, n, x, y, w, h) {
  ctx.setColor('#FFFFFF'); ctx.setLineWidth(5); ctx.strokeRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(3); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  ctx.setFont(FONT.small, 'bold');
  var tw = ctx.measureText(n).width;
  ctx.fillRect(x, y, tw + 8, FONT.small + 4);
  ctx.setColor('#FFFFFF'); ctx.fillText(n, x + 4, y + 2); ctx.setColor('#000000');
}
module.exports = {
  render: function (ctx, env) {
    var p = env.params || {}, marked = p.marked === '1';
    var W = env.w, H = env.h, y = PAD;
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    ctx.setFont(FONT.back); ctx.fillText('‹ Back', PAD, y);
    ctx.setFont(FONT.title, 'bold'); var t = 'Edit Weather?';
    ctx.fillText(t, (W - ctx.measureText(t).width) / 2, y - 2);
    y += 36; ctx.fillRect(PAD, y, W - PAD * 2, RULE); y += PAD;
    // app card
    var ic = 64;
    ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y, ic, ic); ctx.setLineWidth(1);
    ctx.drawCircle(PAD + ic / 2, y + ic / 2, 12);
    for (var a = 0; a < 8; a++) { var r = a * Math.PI / 4; ctx.drawLine(PAD + ic / 2 + Math.cos(r) * 18, y + ic / 2 + Math.sin(r) * 18, PAD + ic / 2 + Math.cos(r) * 24, y + ic / 2 + Math.sin(r) * 24); }
    var tx = PAD + ic + GAP + 4, tw = W - tx - PAD;
    ctx.setFont(FONT.body, 'bold'); ctx.fillText('Weather', tx, y);
    ctx.setFont(FONT.small);
    ctx.fillText('Forecast for your location and saved cities.', tx, y + 26, tw);
    ctx.fillText('apps/internet/weather@full · 4 files · edited 2 d ago', tx, y + 46, tw);
    y += ic + GAP + 6;
    // snapshot
    var bh = 56, hintH = 40;
    var bottom = H - PAD - bh - GAP - bh - GAP - hintH - GAP;
    var sc = Math.min((W - PAD * 2) / W, (bottom - y) / H);
    var sw = Math.round(W * sc), sh = Math.round(H * sc), sx = Math.round((W - sw) / 2), sy = y;
    mockWeather(ctx, sx, sy, sw, sh);
    ctx.setLineWidth(RULE); ctx.strokeRect(sx - 2, sy - 2, sw + 4, sh + 4); ctx.setLineWidth(1);
    if (marked) {
      mark(ctx, '1', sx + 6, sy + Math.round(268 * sc), sw - 12, Math.round(316 * sc));
      mark(ctx, '2', sx + Math.round(12 * sc), sy + Math.round(70 * sc), Math.round(170 * sc), Math.round(110 * sc));
    }
    y = sy + sh + GAP + 2;
    ctx.setFont(FONT.small);
    ctx.fillText(marked ? '2 areas marked' : 'Drag a box or tap the part to change', PAD, y + 12);
    if (marked) drawButton(ctx, env, 'Undo', W - PAD - 100, y, 100, hintH, 'undo');
    y += hintH + GAP;
    ctx.setFont(FONT.body);
    drawTextField(ctx, env, marked ? '1: bigger rows + rain %, 2: add feels-like' : '', PAD, y, W - PAD * 2, bh, 'fld',
                  { placeholder: 'What to change? (optional)' });
    y += bh + GAP;
    var bw = Math.floor((W - PAD * 2 - GAP) / 2);
    drawButton(ctx, env, 'Cancel', PAD, y, bw, bh, 'cancel');
    drawButton(ctx, env, 'Edit with Claude', PAD + bw + GAP, y, bw, bh, 'edit', { filled: true });
  }
};
