// Directions design: data flow, from "Directions" tapped to the screen.
var D = require('./_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, x = PAD, w = W - PAD * 2;
    var top = D.title(ctx, env, 'Data flow', 'Who hands what to whom');
    var rows = 6, gap = Math.floor((H - top - PAD) / rows), bh = Math.min(64, gap - 30);
    function rowY(i) { return top + i * gap; }
    var half = Math.floor((w - GAP * 3) / 2);

    var ev = D.box(ctx, x, rowY(0), half, bh, 'Event / venue', 'Directions tapped');
    var loc = D.box(ctx, W - PAD - half, rowY(0), half, bh, 'location', 'getFresh: origin');
    var mw = Math.floor(w * 0.6);
    var map = D.box(ctx, (W - mw) / 2, rowY(1), mw, bh, 'app.map', 'state.dir {to, mode}');
    D.arrow(ctx, [ev.cx, ev.b, ev.cx, map.cy, map.x, map.cy], { label: 'openPlace pin', ly: -14 });
    D.arrow(ctx, [loc.cx, loc.b, loc.cx, map.cy, map.r, map.cy], { label: 'lat lon acc', ly: -14 });

    var cw = Math.floor(w * 0.27), rw = w - 2 * cw - 2 * GAP * 2;
    var rt = D.box(ctx, x + cw + GAP * 2, rowY(2), rw, bh, 'lib/_route.js', 'route() snap()');
    var cache = D.box(ctx, x, rowY(2), cw, bh, 'disk cache', 'data/routes/');
    var osrm = D.box(ctx, W - PAD - cw, rowY(2), cw, bh, 'OSRM', 'foot bike car');
    D.arrow(ctx, [map.cx, map.b, rt.cx, rt.y], { label: 'from, to, mode', lx: 0 });
    D.arrow(ctx, [cache.r, cache.cy, rt.x, rt.cy], { both: true });
    D.arrow(ctx, [rt.r, rt.cy, osrm.x, osrm.cy], { both: true });

    var R = D.box(ctx, (W - mw) / 2, rowY(3), mw, bh, 'route', 'line + steps + time', { filled: true });
    D.arrow(ctx, [rt.cx, rt.b, R.cx, R.y], { label: 'decode + merge steps' });

    var ov = D.box(ctx, x, rowY(4), half, bh, 'Overview', 'fit, modes, steps');
    var nv = D.box(ctx, W - PAD - half, rowY(4), half, bh, 'Navigate', 'banner, follow');
    D.arrow(ctx, [R.x + 40, R.b, R.x + 40, ov.y]);
    D.arrow(ctx, [ov.r, ov.cy + 18, nv.x, ov.cy + 18], { label: 'Start', ly: -14 });

    var fx = D.box(ctx, W - PAD - half, rowY(5), half, bh, 'GPS fix ~2 s', 'snap: progress, step');
    D.arrow(ctx, [fx.cx, fx.y, nv.cx, nv.b], { label: 'repaint if changed', lx: -half / 2 - 30 });
    var off = D.box(ctx, x, rowY(5), half, bh, 'Off route', '40 m, twice');
    D.arrow(ctx, [fx.x, fx.cy, off.r, off.cy]);
    D.arrow(ctx, [off.x + 14, off.y, off.x + 14, rt.b + 14, rt.x + 24, rt.b + 14, rt.x + 24, rt.b], { dash: true, label: 'reroute' });
  }
};
