// Shake UI mockup v4 (static design preview, no hit zones so the deck swipes).
//   step=mark     frozen app full screen + tool bar (Box / Pen / Text)
//   step=comment  a mark tapped: its comment card, anchored to the mark
//   step=confirm  marks with their comments listed, overall note, Edit
// params: step, marked=1
function btn(ctx, label, x, y, w, h, filled) {
  ctx.setColor('#000000');
  if (filled) ctx.fillRect(x, y, w, h);
  else { ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h); ctx.setColor('#000000');
         ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1); }
  ctx.setColor(filled ? '#FFFFFF' : '#000000');
  ctx.setFont(FONT.small, 'bold');
  var tw = ctx.measureText(label).width;
  ctx.fillText(label, x + (w - tw) / 2, y + (h - FONT.small) / 2 - 1);
  ctx.setColor('#000000');
}
function field(ctx, text, x, y, w, h, ph) {
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h); ctx.setColor('#000000');
  ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  ctx.setFont(FONT.body);
  ctx.fillText(text || ph, x + 10, y + (h - FONT.body) / 2, w - 20);
  if (text) ctx.fillRect(x + 12 + ctx.measureText(text).width, y + 10, 2, h - 20);
}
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
function tag(ctx, n, x, y) {
  ctx.setFont(FONT.body, 'bold');
  var tw = ctx.measureText(n).width;
  ctx.setColor('#000000'); ctx.fillRect(x - 2, y - 2, tw + 14, FONT.body + 10);
  ctx.setColor('#FFFFFF'); ctx.fillText(n, x + 5, y + 3); ctx.setColor('#000000');
}
function haloRect(ctx, x, y, w, h) {
  ctx.setColor('#FFFFFF'); ctx.setLineWidth(7); ctx.strokeRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(4); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
}
function haloLine(ctx, pts) {
  ctx.setLineCap('round'); ctx.setLineJoin('round');
  ctx.setColor('#FFFFFF'); ctx.setLineWidth(8); ctx.strokePolyline(pts, false);
  ctx.setColor('#000000'); ctx.setLineWidth(4); ctx.strokePolyline(pts, false);
  ctx.setLineWidth(1); ctx.setLineCap('butt'); ctx.setLineJoin('miter');
}
function loop(cx, cy, rx, ry) {   // hand-drawn-ish ellipse, slightly open
  var pts = [];
  for (var a = 0.3; a < Math.PI * 2 + 0.6; a += 0.2) {
    var wob = 1 + 0.05 * Math.sin(a * 3);
    pts.push(cx + Math.cos(a) * rx * wob, cy + Math.sin(a) * ry * wob);
  }
  return pts;
}
function marks(ctx, W) {
  // 1 box: the forecast list
  haloRect(ctx, 12, 274, W - 24, 288); tag(ctx, '1', 12, 274);
  // 2 pen: circle round the temperature + an arrow scribble to empty space
  haloLine(ctx, loop(95, 160, 85, 62));
  haloLine(ctx, [182, 150, 260, 130, 330, 140]);
  haloLine(ctx, [314, 128, 332, 140, 316, 154]);
  tag(ctx, '2', 14, 96);
  // 3 text: a note written straight on the screen
  ctx.setFont(FONT.body, 'bold');
  var t = 'feels like 11°?', tw = ctx.measureText(t).width, tx = 344, ty = 128;
  ctx.setColor('#FFFFFF'); ctx.fillRect(tx - 6, ty - 6, tw + 12, FONT.body + 12);
  ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(tx - 6, ty - 6, tw + 12, FONT.body + 12); ctx.setLineWidth(1);
  ctx.fillText(t, tx, ty);
  tag(ctx, '3', tx - 6, ty - 34);
}
function toolbar(ctx, W, H, marked, noTag) {
  var bh = 64, by = H - bh;
  ctx.setColor('#000000'); ctx.fillRect(0, by - RULE, W, bh + RULE);
  ctx.setColor('#FFFFFF'); ctx.fillRect(0, by, W, bh);
  var labels = ['Exit', 'Box', 'Pen', 'Text', 'Undo', 'Next ›'];
  var n = labels.length, g = 6, w = Math.floor((W - g * (n + 1)) / n);
  for (var i = 0; i < n; i++) {
    var on = (i === 2) || i === 5;   // Pen is the active tool; Next is primary
    btn(ctx, labels[i], g + i * (w + g), by + GAP, w, bh - GAP * 2, on);
  }
  // a frozen-screen tag so it is not mistaken for the live app
  if (noTag) return;
  ctx.setFont(FONT.small, 'bold');
  var tg = marked ? 'MARKING · tap a mark to comment' : 'MARKING', tw = ctx.measureText(tg).width;
  ctx.fillRect(W - PAD - tw - 16, by - 44, tw + 16, FONT.small + 10);
  ctx.setColor('#FFFFFF'); ctx.fillText(tg, W - PAD - tw - 8, by - 39); ctx.setColor('#000000');
}
module.exports = {
  render: function (ctx, env) {
    var p = env.params || {}, W = env.w, H = env.h, marked = p.marked === '1';
    ctx.clear('#FFFFFF');
    mockWeather(ctx, W);
    if (marked || p.step === 'comment' || p.step === 'confirm') marks(ctx, W);

    if (p.step === 'mark' || !p.step) { toolbar(ctx, W, H, marked); return; }

    if (p.step === 'comment') {
      toolbar(ctx, W, H, true, true);
      // card anchored under mark 1, pointer up to its edge
      var cy = 478, cx = PAD, cw = W - PAD * 2, ch = 160;
      ctx.setColor('#000000');
      ctx.fillPolygon([W / 2 - 14, cy, W / 2 + 14, cy, W / 2, cy - 16]);
      ctx.setColor('#FFFFFF'); ctx.fillRect(cx, cy, cw, ch);
      ctx.setColor('#000000'); ctx.setLineWidth(4); ctx.strokeRect(cx, cy, cw, ch); ctx.setLineWidth(1);
      tag(ctx, '1', cx + 12, cy + 14);
      ctx.setFont(FONT.body, 'bold'); ctx.fillText('Comment on box 1', cx + 44, cy + 14);
      field(ctx, 'taller rows, add rain %', cx + 12, cy + 50, cw - 24, 52, '');
      var bw = 120;
      btn(ctx, 'Delete mark', cx + 12, cy + 112, 150, 38, false);
      btn(ctx, 'Done', cx + cw - 12 - bw, cy + 112, bw, 38, true);
      return;
    }

    // confirm: marks + comments, overall note
    var sh = Math.round(H * 0.56), sy = H - sh, y = sy + 14;
    ctx.setColor('#FFFFFF'); ctx.fillRect(0, sy, W, sh);
    ctx.setColor('#000000'); ctx.fillRect(0, sy, W, RULE * 2);
    var ic = 48;
    ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y, ic, ic); ctx.setLineWidth(1);
    ctx.drawCircle(PAD + ic / 2, y + ic / 2, 9);
    for (var a = 0; a < 8; a++) { var r = a * Math.PI / 4; ctx.drawLine(PAD + ic / 2 + Math.cos(r) * 13, y + ic / 2 + Math.sin(r) * 13, PAD + ic / 2 + Math.cos(r) * 18, y + ic / 2 + Math.sin(r) * 18); }
    var tx = PAD + ic + GAP + 4, tw2 = W - tx - PAD;
    ctx.setFont(FONT.body, 'bold'); ctx.fillText('Edit Weather', tx, y);
    ctx.setFont(FONT.small);
    ctx.fillText('Forecast for your location · apps/internet/weather@full · 4 files', tx, y + 26, tw2);
    y += ic + 12;
    var rows = [['1', 'Box', 'taller rows, add rain %'],
                ['2', 'Pen', 'show it bigger, next to the city'],
                ['3', 'Text', '"feels like 11°?"']];
    for (var i = 0; i < rows.length; i++) {
      tag(ctx, rows[i][0], PAD + 2, y + 6);
      ctx.setFont(FONT.small, 'bold'); ctx.fillText(rows[i][1], PAD + 36, y + 9);
      ctx.setFont(FONT.body); ctx.fillText(rows[i][2], PAD + 84, y + 6, W - PAD * 2 - 84);
      y += 38;
      ctx.fillRect(PAD, y - 4, W - PAD * 2, 1);
    }
    y += 6;
    field(ctx, '', PAD, y, W - PAD * 2, 50, 'Anything else? (optional)');
    y += 50 + GAP;
    var bw2 = Math.floor((W - PAD * 2 - GAP * 2) / 3);
    btn(ctx, '‹ Marks', PAD, y, bw2, 52, false);
    btn(ctx, 'Cancel', PAD + bw2 + GAP, y, bw2, 52, false);
    btn(ctx, 'Edit with Claude', PAD + (bw2 + GAP) * 2, y, bw2, 52, true);
  }
};
