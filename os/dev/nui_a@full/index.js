// Notification UI 1/5: the glance. The home screen's top, with what is
// waiting set like a newspaper index under the clock.
var N = require('./_nui.js');

var WAITING = [
  ['Mom', 'On my way, should be there by 7', '2m'],
  ['Dentist', 'Tomorrow 9:30, reply C to confirm', '9m'],
  ['Lease renewal', 'Please sign by Friday', '1h']
];
var APPS = ['Phone', 'Messages', 'Calendar', 'Notes', 'Map', 'Music', 'Agent', 'More'];

module.exports = { render: function (ctx, env) {
  ctx.clear(N.PAPER);
  var c = N.compact(env), W = env.w - PAD * 2, y = c ? GAP : PAD + 8;

  // Clock and date
  ctx.setColor(N.INK);
  var big = c ? FONT.hero : FONT.jumbo;
  ctx.setFont(big, 'bold');
  ctx.fillText('9:41', PAD, y);
  ctx.setFont(FONT.body, 'bold');
  rightText(ctx, 'Monday', y + big - FONT.body * 2 - 10, env.w - PAD);
  ctx.setFont(FONT.body);
  rightText(ctx, '30 November', y + big - FONT.body - 4, env.w - PAD);
  y += big + (c ? 12 : 20);
  ctx.fillRect(PAD, y, W, RULE);
  y += RULE + (c ? 12 : 20);

  // What is waiting
  y = N.section(ctx, env, 'Waiting', y, '3 new  ›');
  for (var i = 0; i < WAITING.length; i++) {
    var r = WAITING[i];
    ctx.setFont(FONT.small);
    var tw = ctx.measureText(r[2]).width;
    ctx.fillText(r[2], env.w - PAD - tw, y + 2);
    ctx.setFont(FONT.body, 'bold');
    var nw = ctx.measureText(r[0]).width;
    ctx.fillText(r[0], PAD, y);
    ctx.setFont(FONT.body);
    ctx.fillText(r[1], PAD + nw + 12, y, W - nw - 12 - tw - 16);
    y += FONT.body + (c ? 10 : 14);
  }
  y += c ? 4 : 10;
  N.hair(ctx, PAD, y, W);
  y += 2 + (c ? 14 : 24);

  // The app grid continues below, untouched
  var cols = 4, gw = (W - GAP * 3) / cols, sq = Math.min(c ? 52 : 64, gw - 24);
  for (var k = 0; k < APPS.length; k++) {
    var gx = PAD + (k % cols) * (gw + GAP), gy = y + Math.floor(k / cols) * (sq + FONT.small + 22);
    if (gy + sq + FONT.small > env.h - GAP) break;
    ctx.setColor(N.INK);
    ctx.setLineWidth(2); ctx.strokeRect(gx + (gw - sq) / 2, gy, sq, sq); ctx.setLineWidth(1);
    ctx.setFont(FONT.small);
    var lw = ctx.measureText(APPS[k]).width;
    ctx.fillText(APPS[k], gx + (gw - lw) / 2, gy + sq + GAP);
  }
} };
