// Shake-to-edit user flow (docs/shake-to-edit.md), hand-laid with the
// dirflow box/arrow helpers. Positions are fractions of the widget size.
var D = require('../dirflow@full/_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h;
    var top = D.title(ctx, env, 'Shake to edit', 'Mark up the full-size app, comment marks, confirm.');
    var bh = Math.max(56, Math.round(H * 0.075)), span = H - top - bh - PAD;
    function row(f) { return Math.round(top + span * f); }
    var sw = Math.round(W * 0.40), lx = PAD, rx = W - PAD - sw;

    var shake = D.box(ctx, lx, row(0), sw, bh, 'Shake', '3 spikes, 800 ms');
    var ign = D.box(ctx, rx, row(0), sw, bh, 'Ignored', 'agent screen / no src');
    var mk = D.box(ctx, lx, row(0.25), sw, bh, '1  Mark', 'Box · Pen · Text', { filled: true });
    var cm = D.box(ctx, rx, row(0.25), sw, bh, 'Comment', 'card on one mark');
    var cf = D.box(ctx, lx, row(0.5), sw, bh, '2  Confirm', 'marks + comments', { filled: true });
    var back = D.box(ctx, rx, row(0.5), sw, bh, 'Back to app', 'nothing started');
    var hand = D.box(ctx, lx, row(0.75), sw, bh, 'Handoff', 'prompt + marked PNG');
    var term = D.box(ctx, lx, row(1), sw, bh, 'Terminal', 'agent on the app');

    D.arrow(ctx, [shake.r, shake.cy, ign.x, ign.cy], { label: 'skip', ly: -14 });
    D.arrow(ctx, [shake.cx, shake.b, shake.cx, mk.y], { label: 'freeze', lx: 34 });
    D.arrow(ctx, [mk.r, mk.cy - 12, cm.x, cm.cy - 12], { label: 'tap mark', ly: -14 });
    D.arrow(ctx, [cm.x, cm.cy + 12, mk.r, mk.cy + 12], { label: 'Done', ly: 14 });
    D.arrow(ctx, [mk.cx - 40, mk.b, mk.cx - 40, cf.y], { label: 'Next' });
    D.arrow(ctx, [cf.cx + 40, cf.y, cf.cx + 40, mk.b], { label: 'Marks' });
    D.arrow(ctx, [cf.r, cf.cy, back.x, back.cy], { label: 'Cancel', ly: -14 });
    D.arrow(ctx, [cf.cx, cf.b, cf.cx, hand.y], { label: 'Edit / Enter' });
    D.arrow(ctx, [hand.cx, hand.b, hand.cx, term.y], { label: 'pop + open' });
    ctx.setFont(FONT.small);
    var nx = rx, ny = row(0.75), lh = FONT.small + 4;
    var notes = ['Box: drag. Pen: free draw.', 'Text: tap, type on screen.',
                 'Every mark is numbered and', 'can carry its own comment.', '',
                 'Exit / Back anywhere', '-> back to the app.'];
    for (var i = 0; i < notes.length; i++) ctx.fillText(notes[i], nx, ny + i * lh);
  }
};
