module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 4;
    var r = Math.floor(s * 0.33);
    ctx.setLineWidth(t);
    // Circle
    ctx.drawCircle(cx, cy, r);
    // Tick marks
    var tl = Math.floor(s * 0.06);
    ctx.fillRect(cx - Math.floor(t / 2), cy - r + t, t, tl);
    ctx.fillRect(cx - Math.floor(t / 2), cy + r - t - tl, t, tl);
    ctx.fillRect(cx - r + t, cy - Math.floor(t / 2), tl, t);
    ctx.fillRect(cx + r - t - tl, cy - Math.floor(t / 2), tl, t);
    // Hands
    ctx.drawLine(cx, cy, cx + Math.floor(r * 0.45), cy - Math.floor(r * 0.45));
    ctx.drawLine(cx, cy, cx, cy - Math.floor(r * 0.55));
    // Center dot
    ctx.fillCircle(cx, cy, t + 1);
    // Button on top
    ctx.fillRect(cx - Math.floor(s * 0.05), cy - r - Math.floor(s * 0.08), Math.floor(s * 0.1), Math.floor(s * 0.06));
    // Side lugs
    ctx.drawLine(cx - Math.floor(s * 0.08), cy - r - Math.floor(s * 0.02), cx - Math.floor(s * 0.04), cy - r - Math.floor(s * 0.07));
    ctx.drawLine(cx + Math.floor(s * 0.08), cy - r - Math.floor(s * 0.02), cx + Math.floor(s * 0.04), cy - r - Math.floor(s * 0.07));
}
