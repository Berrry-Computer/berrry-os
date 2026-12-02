// Map app: its states and what moves between them (design doc page).
var D = require('../dirflow@full/_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, x = PAD, w = W - PAD * 2;
    var top = D.title(ctx, env, 'Map: states', 'Back walks up this chart; in a modal it closes it');
    var g = Math.floor((H - top - PAD) / 5), bh = Math.min(60, g - 34), half = Math.floor((w - GAP * 4) / 2);
    var browse = D.box(ctx, x, top, half, bh, 'Browse', 'pins, you, zoom, Locate');
    var search = D.box(ctx, W - PAD - half, top, half, bh, 'Search', 'app.mapsearch screen');
    D.arrow(ctx, [browse.r, browse.cy - 10, search.x, search.cy - 10], { label: 'search', ly: -14 });
    var card = D.box(ctx, (W - half) / 2, top + g, half, bh, 'Place card', 'Details | Directions');
    D.arrow(ctx, [browse.cx, browse.b, browse.cx, card.cy, card.x, card.cy], { label: 'pin tap', lx: -10, ly: 6 });
    D.arrow(ctx, [search.cx, search.b, search.cx, card.cy, card.r, card.cy], { label: 'result', lx: 10, ly: 6 });
    var ov = D.box(ctx, x, top + g * 2, half, bh, 'Overview', 'route, modes, Start');
    var st = D.box(ctx, W - PAD - half, top + g * 2, half, bh, 'Steps sheet', 'End trip here');
    D.arrow(ctx, [card.cx - 30, card.b, card.cx - 30, ov.y + 12, ov.r, ov.y + 12], { label: 'Directions', lx: -6, ly: 8 });
    D.arrow(ctx, [ov.r, ov.cy + 12, st.x, ov.cy + 12], { both: true, label: 'list / Back', ly: 14 });
    var nv = D.box(ctx, (W - half * 1.2) / 2, top + g * 3, half * 1.2, bh, 'Navigate', 'live | stepped · heading-up', { filled: true });
    D.arrow(ctx, [ov.cx + 40, ov.b, ov.cx + 40, nv.y], { label: 'Start', lx: -30 });
    D.arrow(ctx, [ov.cx + 100, nv.y, ov.cx + 100, ov.b], { label: 'Back', lx: 30 });
    D.arrow(ctx, [nv.r, nv.cy, st.cx, nv.cy, st.cx, st.b], { label: 'list', ly: -12 });
    var ar = D.box(ctx, x, top + g * 4, half, bh, 'Arrived', 'GPS + screen lock off');
    var rr = D.box(ctx, W - PAD - half, top + g * 4, half, bh, 'Rerouting...', 'off route 2 fixes');
    D.arrow(ctx, [nv.cx - 40, nv.b, ar.cx, ar.y], { label: '< 80 ft', lx: -16 });
    D.arrow(ctx, [nv.cx + 40, nv.b, rr.cx - 30, rr.y], { label: 'off route', lx: 12 });
    D.arrow(ctx, [rr.cx + 30, rr.y, nv.r - 20, nv.b], { dash: true });
    // Out: back to where the trip came from, or Browse.
    D.arrow(ctx, [ar.x + 14, ar.y, ar.x + 14, browse.b + 30, browse.x + 14, browse.b + 30, browse.x + 14, browse.b],
            { dash: true, label: 'Done / End', ly: 0 });
  }
};
