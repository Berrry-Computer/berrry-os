// Notification design 3/4: the surfaces, drawn as they would look.
var S = require('../next_a@full/_slide.js');
var ROWS = [
  ['WhatsApp', 'Mom', 'on my way?', '2m', ['Reply', 'Mark read']],
  ['Calendar', 'Dentist', 'in 30 min, 4th St', '9m', ['Open']],
  ['Gmail', 'Lease renewal', 'Please sign by Friday', '1h', ['Open']]
];
module.exports = { render: function (ctx, env) {
  ctx.clear('#FFFFFF');
  var y = S.title(ctx, env, 'NOTIFICATIONS 3/4', 'Shade app + home strip');
  var W = env.w - PAD * 2, c = S.compact(env), bh = c ? 28 : 32, gap = c ? 6 : 10;
  // Home strip
  S.text(ctx, 'HOME STRIP', PAD, y, FONT.small, true); y += FONT.small + 6;
  S.box(ctx, PAD, y, W, c ? 34 : 44, true);
  S.text(ctx, '3 new: Mom, Dentist, +1', PAD + 12, y + (c ? 8 : 12), FONT.body, true, true, W - 24);
  y += (c ? 34 : 44) + (c ? 12 : 20);
  // Shade
  S.text(ctx, 'APP.NOTIFICATIONS@FULL', PAD, y, FONT.small, true);
  S.text(ctx, 'Clear all', env.w - PAD - 80, y, FONT.small, true); y += FONT.small + 8;
  ctx.fillRect(PAD, y, W, RULE); y += RULE + gap;
  // A row is meta + title + text + buttons; draw only the rows that fit.
  var rowH = FONT.small + 4 + FONT.body + 2 + FONT.body + gap + bh + gap + RULE + gap;
  var n = Math.max(1, Math.min(ROWS.length, Math.floor((env.h - y - FONT.small - 8) / rowH)));
  for (var i = 0; i < n; i++) {
    var r = ROWS[i];
    S.text(ctx, r[0].toUpperCase() + ' · ' + r[3], PAD, y, FONT.small, true); y += FONT.small + 4;
    S.text(ctx, r[1], PAD, y, FONT.body, true, false, W); y += FONT.body + 2;
    S.text(ctx, r[2], PAD, y, FONT.body, false, false, W); y += FONT.body + gap;
    var bx = PAD;
    for (var k = 0; k < r[4].length; k++) {
      ctx.setFont(FONT.small, 'bold');
      var bw = ctx.measureText(r[4][k]).width + 24;
      S.box(ctx, bx, y, bw, bh, false);
      S.text(ctx, r[4][k], bx + 12, y + (bh - FONT.small) / 2, FONT.small, true);
      bx += bw + GAP;
    }
    S.box(ctx, env.w - PAD - 90, y, 90, bh, false);
    S.text(ctx, 'Dismiss', env.w - PAD - 78, y + (bh - FONT.small) / 2, FONT.small, true);
    y += bh + gap;
    ctx.fillRect(PAD, y, W, RULE); y += RULE + gap;
  }
  S.text(ctx, '< 1/2 >   paged, not scrolled', PAD, y, FONT.small, false);
} };
