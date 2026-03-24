module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 2;
    var r = Math.floor(Math.min(w, h) * 0.30);
    ctx.drawCircle(cx, cy, r);
    ctx.drawCircle(cx, cy, r - 1);
    // Hour hand
    ctx.drawLine(cx, cy, cx, cy - Math.floor(r * 0.55));
    // Minute hand
    ctx.drawLine(cx, cy, cx + Math.floor(r * 0.45), cy - Math.floor(r * 0.3));
    // Center dot
    ctx.fillCircle(cx, cy, 2);
}
