// Shake-to-edit user flow (docs/shake-to-edit.md), hand-laid with the
// dirflow box/arrow helpers. Positions are fractions of the widget size.
var D = require('../dirflow@full/_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h;
    var top = D.title(ctx, env, 'Shake to edit', 'Mark on the full-size app, then confirm.');
    var bh = Math.max(56, Math.round(H * 0.075)), span = H - top - bh - PAD;
    function row(f) { return Math.round(top + span * f); }
    var bw = Math.round(W * 0.44), sw = Math.round(W * 0.40);
    var cx = Math.round((W - bw) / 2), lx = PAD, rx = W - PAD - sw;

    var shake = D.box(ctx, lx, row(0), sw, bh, 'Shake', '3 spikes, 800 ms');
    var ign = D.box(ctx, rx, row(0), sw, bh, 'Ignored', 'agent screen / no src');
    var mk = D.box(ctx, lx, row(0.25), sw, bh, '1  Mark', 'frozen app, full screen', { filled: true });
    var cf = D.box(ctx, lx, row(0.5), sw, bh, '2  Confirm', 'card + what to change', { filled: true });
    var back = D.box(ctx, rx, row(0.375), sw, bh, 'Back to app', 'nothing started');
    var hand = D.box(ctx, lx, row(0.75), sw, bh, 'Handoff', 'prompt + marked PNG');
    var term = D.box(ctx, lx, row(1), sw, bh, 'Terminal', 'agent on the app');

    D.arrow(ctx, [shake.r, shake.cy, ign.x, ign.cy], { label: 'skip', ly: -14 });
    D.arrow(ctx, [shake.cx, shake.b, shake.cx, mk.y], { label: 'snapshot', lx: 40 });
    D.arrow(ctx, [mk.cx - 40, mk.b, mk.cx - 40, cf.y], { label: 'Next' });
    D.arrow(ctx, [cf.cx + 40, cf.y, cf.cx + 40, mk.b], { label: 'Re-mark' });
    D.arrow(ctx, [mk.r, mk.cy, back.cx, mk.cy, back.cx, back.y], { label: 'Exit / Back', lx: -20, ly: -14 });
    D.arrow(ctx, [cf.r, cf.cy, back.cx, cf.cy, back.cx, back.b], { label: 'Cancel', lx: -20, ly: 14 });
    D.arrow(ctx, [cf.cx, cf.b, cf.cx, hand.y], { label: 'Edit / Enter' });
    D.arrow(ctx, [hand.cx, hand.b, hand.cx, term.y], { label: 'pop + open' });
    ctx.setFont(FONT.small);
    var nx = rx, ny = row(0.75);
    ctx.fillText('Mark: tap = spot, drag =', nx, ny);
    ctx.fillText('box, tap a mark removes it.', nx, ny + FONT.small + 4);
    ctx.fillText('Nothing marked is fine:', nx, ny + (FONT.small + 4) * 3);
    ctx.fillText('Next goes straight on.', nx, ny + (FONT.small + 4) * 4);
  }
};
