// Notification UI 4/5: replying in place. The message being answered is
// quoted with a margin bar; the reply goes back through the app's own action.
var N = require('../nui_a@full/_nui.js');

module.exports = { render: function (ctx, env) {
  ctx.clear(N.PAPER);
  var c = N.compact(env), W = env.w - PAD * 2;
  var y = N.header(ctx, env, 'Reply to Mom') + (c ? 14 : 28);

  // Quote
  var qy = y;
  ctx.setFont(FONT.small);
  ctx.fillText('Mom · 7:03', PAD + 18, y);
  y += FONT.small + 8;
  y = N.para(ctx, 'Do you want me to pick up bread? They have the sourdough you like.',
             PAD + 18, y, W - 18, FONT.body, false, 8);
  ctx.fillRect(PAD, qy, 4, y - qy - 8);
  y += c ? 14 : 28;

  // Field with typed text and caret
  var fh = c ? 88 : 120;
  ctx.setLineWidth(2); ctx.strokeRect(PAD, y, W, fh); ctx.setLineWidth(1);
  ctx.setFont(FONT.body);
  var typed = 'Yes please, and some milk';
  ctx.fillText(typed, PAD + 14, y + 14);
  ctx.fillRect(PAD + 14 + ctx.measureText(typed).width + 2, y + 12, 2, FONT.body + 4);
  y += fh + 12;

  // Send
  var bh = c ? 48 : 56, bw = 150;
  ctx.setFont(FONT.small);
  var note = 'Sent with WhatsApp’s reply';
  ctx.fillText(note, PAD, y + (bh - FONT.small) / 2);
  N.button(ctx, 'Send', env.w - PAD - bw, y, bw, bh, true);
  y += bh + (c ? 18 : 36);

  // Quick replies: one tap fills the field (soft-keyboard hosts cover this
  // area with the keyboard while typing; it shows when the field is idle)
  var quick = ['On my way', 'Thank you!', 'Call you later'];
  var qh = c ? 44 : 52;
  if (y + FONT.label + GAP + 4 + qh <= env.h - GAP) {
    y = N.section(ctx, env, 'Quick replies', y, null);
    var qx = PAD;
    for (var i = 0; i < quick.length; i++) {
      ctx.setFont(FONT.body);
      var qw = ctx.measureText(quick[i]).width + 32;
      if (qx + qw > env.w - PAD) { qx = PAD; y += qh + GAP; }
      if (y + qh > env.h - GAP) break;
      N.button(ctx, quick[i], qx, y, qw, qh, false);
      qx += qw + GAP;
    }
  }
} };
