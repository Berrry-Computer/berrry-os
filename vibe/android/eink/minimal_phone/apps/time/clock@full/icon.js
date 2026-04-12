module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 2;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var r = Math.floor(s * 0.30);
    for (var i = 0; i < t; i++) ctx.drawCircle(cx, cy, r - i);
    // Hour hand
    for (var i = 0; i < t; i++) ctx.drawLine(cx + i, cy, cx + i, cy - Math.floor(r * 0.55));
    // Minute hand
    for (var i = 0; i < t; i++) ctx.drawLine(cx + i, cy, cx + Math.floor(r * 0.45) + i, cy - Math.floor(r * 0.3));
    // Center dot
    ctx.fillCircle(cx, cy, t + 1);
}
