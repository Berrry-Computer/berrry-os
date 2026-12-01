// Notification UI 5/5: first run, before access is granted. A small stack of
// paper slips, one sentence, one filled button, the path in Settings.
var N = require('../nui_a@full/_nui.js');

module.exports = { render: function (ctx, env) {
  ctx.clear(N.PAPER);
  var c = N.compact(env), W = env.w - PAD * 2, cx = env.w / 2;
  var top = N.header(ctx, env, 'Notifications');

  // Measure the block, then center it in what is left
  var sw = c ? 150 : 200, sh = c ? 46 : 60, step = c ? 12 : 16;
  var artH = sh + step * 2;
  ctx.setFont(FONT.heading, 'bold');
  var tl = wrapText(ctx, 'Your notifications, on paper', W - PAD * 2);
  ctx.setFont(FONT.body);
  var bl = wrapText(ctx, 'Berrry lists what your apps post, so you can read, answer or clear it here. Nothing leaves the phone.', W - PAD * 2);
  var bh = c ? 52 : 60;
  var blockH = artH + (c ? 18 : 32) + tl.length * (FONT.heading + 6) + 10 +
               bl.length * (FONT.body + 8) + (c ? 16 : 28) + bh + 14 + FONT.small;
  var y = top + Math.max(c ? 10 : 20, (env.h - top - blockH) / 2);

  // Three slips, offset like a small pile; the front one has two text lines
  ctx.setColor(N.INK);
  for (var i = 2; i >= 0; i--) {
    var x = cx - sw / 2 + (i - 1) * step, yy = y + (2 - i) * step;
    ctx.setColor(N.PAPER); ctx.fillRect(x, yy, sw, sh);
    ctx.setColor(N.INK); ctx.setLineWidth(2); ctx.strokeRect(x, yy, sw, sh); ctx.setLineWidth(1);
    if (i === 0) {
      ctx.fillRect(x + 14, yy + sh * 0.32, sw * 0.45, 4);
      ctx.fillRect(x + 14, yy + sh * 0.58, sw * 0.7, 3);
    }
  }
  y += artH + (c ? 18 : 32);

  ctx.setFont(FONT.heading, 'bold');
  for (var t = 0; t < tl.length; t++) { centerText(ctx, tl[t], y, env.w); y += FONT.heading + 6; }
  y += 10;
  ctx.setFont(FONT.body);
  for (var b = 0; b < bl.length; b++) { centerText(ctx, bl[b], y, env.w); y += FONT.body + 8; }
  y += c ? 16 : 28;

  var bw = Math.min(W, 300);
  N.button(ctx, 'Turn on access', cx - bw / 2, y, bw, bh, true);
  y += bh + 14;
  ctx.setFont(FONT.small);
  centerText(ctx, 'Settings › Notification access › Berrry', y, env.w);
} };
