module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 2;
    var r = Math.floor(s * 0.30);
    // Clock circle
    for (var i = 0; i < t; i++) ctx.drawCircle(cx, cy, r - i);
    // Bell top
    for (var i = 0; i < t; i++) ctx.drawCircle(cx, cy - r - Math.floor(s * 0.06), Math.floor(s * 0.06) - i);
    // Clapper
    ctx.fillCircle(cx, cy + r + Math.floor(t * 1.5), t + 1);
    // Alarm hands (pointing to 12 and 2)
    for (var i = 0; i < t; i++) ctx.drawLine(cx + i, cy, cx + i, cy - Math.floor(r * 0.5));
    for (var i = 0; i < t; i++) ctx.drawLine(cx + i, cy, cx + Math.floor(r * 0.35) + i, cy - Math.floor(r * 0.25));
    ctx.fillCircle(cx, cy, t + 1);
}
