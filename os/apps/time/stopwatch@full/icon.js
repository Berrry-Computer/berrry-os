// Stopwatch. The rim is one ring polygon (no single-pixel pips at the four
// compass points, which a sampled drawCircle leaves); the hand and side lugs run
// at a clean 45 degrees on whole pixels and mirror about the stroke axis.
module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 4;
    var r = Math.floor(s * 0.33);
    var ax = cx + (t % 2) / 2, ay = cy + (t % 2) / 2;   // where a t-wide line is centred
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    // Circle (same extent as drawCircle(cx, cy, r) with width t)
    var ro = r + (t % 2) / 2, ri = ro - t, N = 96, pts = [], i, a;
    for (i = 0; i <= N; i++) { a = 2 * Math.PI * i / N; pts.push(ax + Math.cos(a) * ro, ay + Math.sin(a) * ro); }
    for (i = N; i >= 0; i--) { a = 2 * Math.PI * i / N; pts.push(ax + Math.cos(a) * ri, ay + Math.sin(a) * ri); }
    ctx.fillPolygon(pts);
    // Tick marks
    var tl = Math.floor(s * 0.06);
    ctx.fillRect(cx - Math.floor(t / 2), cy - r + t, t, tl);
    ctx.fillRect(cx - Math.floor(t / 2), cy + r - t - tl, t, tl);
    ctx.fillRect(cx - r + t, cy - Math.floor(t / 2), tl, t);
    ctx.fillRect(cx + r - t - tl, cy - Math.floor(t / 2), tl, t);
    // Hands
    var hl = Math.floor(r * 0.45);
    ctx.drawLine(cx, cy, cx + hl, cy - hl);
    ctx.drawLine(cx, cy, cx, cy - Math.floor(r * 0.55));
    // Center dot
    ctx.fillCircle(cx, cy, t + 1);
    // Button on top, centred on the stroke axis
    var bw = 2 * Math.floor(s * 0.05) + (t % 2);
    ctx.fillRect(cx - Math.floor(s * 0.05), cy - r - Math.floor(s * 0.08), bw, Math.floor(s * 0.06));
    // Side lugs: 45-degree, mirrored
    var g = Math.round(s * 0.04), d = Math.round(s * 0.045), ly = cy - r - Math.round(s * 0.02);
    ctx.drawLine(cx - g - d, ly, cx - g, ly - d);
    ctx.drawLine(cx + g + d, ly, cx + g, ly - d);
    ctx.setLineWidth(1);
}
