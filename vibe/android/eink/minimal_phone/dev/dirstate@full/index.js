// Directions design: the modes and what moves between them.
var D = require('../dirflow@full/_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, x = PAD, w = W - PAD * 2;
    var top = D.title(ctx, env, 'Modes', 'X from any mode returns to the plain map');
    var g = Math.floor((H - top - PAD) / 4), bh = 64, bw = Math.floor(w * 0.38);
    var ov = D.box(ctx, (W - bw) / 2, top, bw, bh, 'Overview', 'mode, Steps');
    var lv = D.box(ctx, x, top + g * 1.3, bw, bh, 'Live', 'GPS moves you');
    var st = D.box(ctx, W - PAD - bw, top + g * 1.3, bw, bh, 'Stepped', '< > by hand');
    D.arrow(ctx, [ov.cx - 40, ov.b, lv.cx, lv.y], { label: 'Start + fix', lx: -30 });
    D.arrow(ctx, [ov.cx + 40, ov.b, st.cx, st.y], { label: 'Start, no fix', lx: 30 });
    D.arrow(ctx, [lv.r, lv.cy - 14, st.x, st.cy - 14], { label: 'fix lost', ly: -16 });
    D.arrow(ctx, [st.x, st.cy + 14, lv.r, lv.cy + 14], { label: 'fix back', ly: 16 });
    var rr = D.box(ctx, x, top + g * 2.6, bw, bh, 'Reroute', 'new route()');
    D.arrow(ctx, [lv.cx - 30, lv.b, rr.cx - 30, rr.y], { label: 'off 40 m', lx: -10 });
    D.arrow(ctx, [rr.cx + 30, rr.y, lv.cx + 30, lv.b], { label: 'route', lx: 24 });
    var ar = D.box(ctx, W - PAD - bw, top + g * 2.6, bw, bh, 'Arrived', 'pin stays');
    D.arrow(ctx, [lv.r - 10, lv.b, ar.x + 10, ar.y], { label: '< 25 m', ly: -6 });
    D.arrow(ctx, [st.cx, st.b, ar.cx, ar.y], { label: 'last step', lx: 40 });
    var sh = D.box(ctx, (W - bw) / 2, top + g * 3.6, bw, bh, 'Steps sheet', 'from either mode');
    ctx.setFont(FONT.small);
    ctx.fillText('List key opens it; Back returns', sh.x - 40, sh.b + 6, w);
  }
};
