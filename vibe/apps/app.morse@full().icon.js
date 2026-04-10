module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Dots (top row) - bigger for e-ink visibility
    var r = Math.max(3, Math.floor(s * 0.07));
    var gap = Math.floor(s * 0.2);
    var dotY = cy - Math.floor(s * 0.1);
    ctx.fillCircle(cx - gap, dotY, r);
    ctx.fillCircle(cx, dotY, r);
    ctx.fillCircle(cx + gap, dotY, r);
    // Dashes (bottom row)
    var dashW = Math.floor(s * 0.16);
    var dashH = Math.max(t, Math.floor(s * 0.04));
    var dashY = cy + Math.floor(s * 0.08);
    ctx.fillRect(cx - gap - Math.floor(dashW / 2), dashY, dashW, dashH);
    ctx.fillRect(cx - Math.floor(dashW / 2), dashY, dashW, dashH);
    ctx.fillRect(cx + gap - Math.floor(dashW / 2), dashY, dashW, dashH);
}
