// Directions v2 design: the whole flow, with what changes marked (*).
var D = require('../dirflow@full/_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, x = PAD, w = W - PAD * 2;
    var top = D.title(ctx, env, 'Flow v2', '* = new or changed');
    var g = Math.floor((H - top - PAD) / 6), bh = Math.min(62, g - 26), half = Math.floor((w - GAP * 3) / 2);
    var a = D.box(ctx, x, top, half, bh, 'Event / SMS', 'link to=...');
    var b = D.box(ctx, W - PAD - half, top, half, bh, 'Map pin / search *', 'card: Directions');
    var ov = D.box(ctx, (W - half * 1.3) / 2, top + g, half * 1.3, bh, 'Overview', 'mi *, ±fix settles *');
    D.arrow(ctx, [a.cx, a.b, a.cx, ov.cy, ov.x, ov.cy]);
    D.arrow(ctx, [b.cx, b.b, b.cx, ov.cy, ov.r, ov.cy]);
    var nv = D.box(ctx, (W - half * 1.3) / 2, top + g * 2.4, half * 1.3, bh, 'Navigate', 'heading-up *, zoom by speed *', { filled: true });
    D.arrow(ctx, [ov.cx - 30, ov.b, nv.cx - 30, nv.y], { label: 'Start', lx: -34 });
    D.arrow(ctx, [nv.cx + 30, nv.y, ov.cx + 30, ov.b], { label: 'Back', lx: 34 });
    var rr = D.box(ctx, x, top + g * 3.8, half, bh, 'Rerouting... *', 'said in the banner');
    var st = D.box(ctx, W - PAD - half, top + g * 3.8, half, bh, 'Stepped', 'no fix: < >');
    D.arrow(ctx, [nv.x + 30, nv.b, rr.cx, rr.y], { label: 'off route' });
    D.arrow(ctx, [nv.r - 30, nv.b, st.cx, st.y], { label: 'fix lost' });
    var ar = D.box(ctx, (W - half * 1.3) / 2, top + g * 5.1, half * 1.3, bh, 'Arrived *', 'Done -> where you came from');
    D.arrow(ctx, [nv.cx, nv.b, ar.cx, ar.y], { label: '< 80 ft', lx: 0, ly: 30 });
  }
};
