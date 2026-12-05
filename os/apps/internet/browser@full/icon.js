// Browser icon — globe with lines.
// The rim and the curved meridians are band polygons sharing one centre with
// the straight lines (the stroke axis), so the globe is mirror-symmetric and
// has no single-pixel pips at the poles or segment kinks in the meridian arch.
module.exports = function(ctx, env) {
    var s = Math.min(env.w, env.h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(env.w / 2), cy = Math.floor(env.h / 2);
    var r = Math.round(s * 0.35);
    var ax = cx + (t % 2) / 2, ay = cy + (t % 2) / 2;   // where a t-wide line is centred
    var N = 96;

    ctx.setColor(THEME.ink);
    ctx.setLineWidth(t);

    // Globe rim: outer circle out, inner circle back (even-odd leaves a ring).
    var ro = r + t / 2, ri = r - t / 2, pts = [], i, a;
    for (i = 0; i <= N; i++) { a = 2 * Math.PI * i / N; pts.push(ax + Math.cos(a) * ro, ay + Math.sin(a) * ro); }
    for (i = N; i >= 0; i--) { a = 2 * Math.PI * i / N; pts.push(ax + Math.cos(a) * ri, ay + Math.sin(a) * ri); }
    ctx.fillPolygon(pts);

    // Horizontal lines, ending inside the rim band so no end cap shows
    var e = Math.round(r * 0.866), m = Math.round(r * 0.5);
    ctx.drawLine(cx - r, cy, cx + r, cy);
    ctx.drawLine(cx - e, cy - m, cx + e, cy - m);
    ctx.drawLine(cx - e, cy + m, cx + e, cy + m);

    // Vertical meridian
    ctx.drawLine(cx, cy - r, cx, cy + r);

    // Curved meridian: an arch over the northern half (half-ellipse, rx = r/2,
    // ry = r) from the equator through the pole, as one band polygon.
    var p = [], k, b, n = N / 2;
    for (k = 0; k <= n; k++) { b = Math.PI * k / n; p.push(ax - Math.cos(b) * (r * 0.5 + t / 2), ay - Math.sin(b) * (r + t / 2)); }
    for (k = n; k >= 0; k--) { b = Math.PI * k / n; p.push(ax - Math.cos(b) * (r * 0.5 - t / 2), ay - Math.sin(b) * (r - t / 2)); }
    ctx.fillPolygon(p);
    ctx.setLineWidth(1);
}
