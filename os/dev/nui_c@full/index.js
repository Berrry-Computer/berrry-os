// Notification UI 3/5: one notification opened. The whole conversation set
// as a short letter; actions pinned to the bottom, the primary one filled.
var N = require('../nui_a@full/_nui.js');

var MSGS = [
  ['7:02', 'On my way, should be there by 7.'],
  ['7:03', 'Do you want me to pick up bread?'],
  ['7:03', 'They have the sourdough you like.']
];

module.exports = { render: function (ctx, env) {
  ctx.clear(N.PAPER);
  var c = N.compact(env), W = env.w - PAD * 2;
  var y = N.header(ctx, env, 'WhatsApp') + (c ? 14 : 28);

  // Sender
  var ms = c ? 40 : 52;
  N.mark(ctx, 'W', PAD, y, ms);
  ctx.setColor(N.INK);
  ctx.setFont(FONT.heading, 'bold');
  ctx.fillText('Mom', PAD + ms + 16, y - 2);
  ctx.setFont(FONT.small);
  ctx.fillText('3 messages · 2 min ago', PAD + ms + 16, y + FONT.heading + 4);
  y += ms + (c ? 16 : 28);

  // Messages: time in the margin column, text beside it
  var btnH = c ? 48 : 56, btnTop = env.h - (c ? GAP : PAD) - btnH * 2 - GAP;
  ctx.setFont(FONT.small);
  var col = ctx.measureText('00:00').width + 16;
  for (var i = 0; i < MSGS.length; i++) {
    if (y + FONT.body > btnTop - 16) break;
    ctx.setFont(FONT.small);
    ctx.fillText(MSGS[i][0], PAD, y + 2);
    var mf = c ? FONT.body : FONT.title;
    y = N.para(ctx, MSGS[i][1], PAD + col, y - (mf - FONT.body) / 2, W - col, mf, false, 10);
    y += c ? 6 : 14;
  }

  // Also waiting from the same app, when there is room above the buttons
  var also = [['Work chat', 'Standup moved to 10'], ['Dana', 'Photo']];
  var need = (c ? 14 : 24) + FONT.label + GAP + 4 + also.length * (FONT.body + 14);
  if (y + need < btnTop - 12) {
    y = btnTop - 12 - need + (c ? 14 : 24);
    y = N.section(ctx, env, 'Also from WhatsApp', y, null);
    for (var a = 0; a < also.length; a++) {
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText(also[a][0], PAD, y);
      var nw = ctx.measureText(also[a][0]).width;
      ctx.setFont(FONT.body);
      ctx.fillText(also[a][1], PAD + nw + 12, y, W - nw - 12);
      y += FONT.body + 14;
    }
  }

  // Actions: two rows of two
  var bw = (W - GAP) / 2;
  N.button(ctx, 'Reply', PAD, btnTop, bw, btnH, true);
  N.button(ctx, 'Mark read', PAD + bw + GAP, btnTop, bw, btnH, false);
  N.button(ctx, 'Open WhatsApp', PAD, btnTop + btnH + GAP, bw, btnH, false);
  N.button(ctx, 'Dismiss', PAD + bw + GAP, btnTop + btnH + GAP, bw, btnH, false);
} };
