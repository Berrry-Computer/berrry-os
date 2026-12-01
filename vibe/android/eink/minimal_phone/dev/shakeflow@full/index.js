// Shake-to-edit user flow (docs/shake-to-edit.md), hand-laid with the
// dirflow box/arrow helpers. Positions are fractions of the widget size.
var D = require('../dirflow@full/_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h;
    var top = D.title(ctx, env, 'Shake to edit', 'Shake shows the app to mark up; only Edit starts a session.');
    var bh = Math.max(60, Math.round(H * 0.085)), span = H - top - bh - PAD;
    function row(f) { return Math.round(top + span * f); }
    var bw = Math.round(W * 0.44), sw = Math.round(W * 0.40);
    var cx = Math.round((W - bw) / 2), lx = PAD, rx = W - PAD - sw;

    var shake = D.box(ctx, cx, row(0), bw, bh, 'Shake', '3 spikes, 800 ms');
    var svc = D.box(ctx, lx, row(0.22), sw, bh, 'service.shake', 'app on screen?');
    var ign = D.box(ctx, rx, row(0.22), sw, bh, 'Ignored', 'agent screen / no src');
    var conf = D.box(ctx, cx, row(0.45), bw, bh, 'app.shakeedit', 'mark + say what', { filled: true });
    var back = D.box(ctx, lx, row(0.70), sw, bh, 'Back to app', 'nothing started');
    var hand = D.box(ctx, rx, row(0.70), sw, bh, 'Handoff', 'prompt + marked PNG');
    var term = D.box(ctx, rx, row(1), sw, bh, 'Terminal', 'agent on the app');

    D.arrow(ctx, [shake.x, shake.cy, svc.cx, shake.cy, svc.cx, svc.y]);
    D.arrow(ctx, [svc.r, svc.cy, ign.x, ign.cy], { label: 'no', ly: -14 });
    D.arrow(ctx, [svc.cx, svc.b, svc.cx, conf.cy, conf.x, conf.cy], { label: 'yes', lx: 22 });
    var bx = Math.min(conf.x + 30, back.r - 30);
    D.arrow(ctx, [bx, conf.b, bx, back.y], { label: 'Cancel / Back' });
    D.arrow(ctx, [conf.r - 30, conf.b, conf.r - 30, hand.y], { label: 'Edit / Enter' });
    D.arrow(ctx, [hand.cx, hand.b, hand.cx, term.y], { label: 'pop + open' });
    ctx.setFont(FONT.small);
    ctx.fillText('3 s cooldown; a shake on', lx, row(1) + 8);
    ctx.fillText('this screen is ignored', lx, row(1) + 8 + FONT.small + 4);
  }
};
