// Notification UI 2/5: the shade (app.notifications@full). Grouped by day,
// one row per conversation, the app mark in a quiet left column.
var N = require('../nui_a@full/_nui.js');

var DAYS = [
  ['Today', [
    ['W', 'WhatsApp', '2m', 'Mom', '3 messages', 'On my way, should be there by 7. Do you want me to pick up bread?'],
    ['C', 'Calendar', '9m', 'Dentist', null, 'Tomorrow at 9:30, 4th Street. Reply C to confirm.'],
    ['G', 'Gmail', '1h', 'Lease renewal', null, 'Hi, the renewal is attached. Please sign by Friday so we can file it.']
  ]],
  ['Earlier', [
    ['M', 'Maps', 'Sun', 'Saved trip', null, 'Portland weekend is ready offline.'],
    ['B', 'Bank', 'Sat', 'Card used', null, 'A purchase was made at Corner Bakery.']
  ]]
];

module.exports = { render: function (ctx, env) {
  ctx.clear(N.PAPER);
  var c = N.compact(env), W = env.w - PAD * 2;
  var y = N.header(ctx, env, 'Notifications', 'Clear all') + (c ? 12 : 20);
  var ms = c ? 32 : 40, tx = PAD + ms + 16, tw = env.w - PAD - tx;
  var bottom = env.h - (c ? GAP : PAD) - FONT.small - 12;
  var rowH = FONT.small + 6 + FONT.body + 4 + (FONT.body + 6) * 2 + (c ? 14 : 22);

  out:
  for (var d = 0; d < DAYS.length; d++) {
    if (y + FONT.label + GAP + rowH > bottom) break;
    y = N.section(ctx, env, DAYS[d][0], y, d === 0 ? '3' : null);
    var rows = DAYS[d][1];
    for (var i = 0; i < rows.length; i++) {
      if (y + rowH > bottom) break out;
      var r = rows[i];
      N.mark(ctx, r[0], PAD, y + 2, ms);
      ctx.setColor(N.INK);
      ctx.setFont(FONT.small);
      ctx.fillText(r[1], tx, y);
      rightText(ctx, r[2], y, env.w - PAD);
      var ly = y + FONT.small + 6;
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText(r[3], tx, ly);
      if (r[4]) {
        var nw = ctx.measureText(r[3]).width;
        ctx.setFont(FONT.small);
        ctx.fillText(r[4], tx + nw + 10, ly + 2);
      }
      ly += FONT.body + 4;
      ly = N.para(ctx, r[5], tx, ly, tw, FONT.body, false, 6, 2);
      y = ly + (c ? 4 : 10);
      N.hair(ctx, tx, y, tw);
      y += 2 + (c ? 8 : 12);
    }
    y += c ? 4 : 8;
  }

  // Pager: caption centered, chevrons on the margins (paged, not scrolled)
  ctx.setColor(N.INK);
  ctx.setFont(FONT.small);
  var py = env.h - (c ? GAP : PAD) - FONT.small;
  centerText(ctx, '1 of 2', py, env.w);
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText('›', env.w - PAD - 10, py - 2);
} };
