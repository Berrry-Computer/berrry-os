module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2);
    var cy = Math.floor(h / 2);
    var r = 3;
    var gap = 10;
    ctx.fillCircle(cx - gap, cy - 6, r);
    ctx.fillCircle(cx, cy - 6, r);
    ctx.fillCircle(cx + gap, cy - 6, r);
    ctx.fillRect(cx - gap - 4, cy + 4, 8, 3);
    ctx.fillRect(cx - 4, cy + 4, 8, 3);
    ctx.fillRect(cx + gap - 4, cy + 4, 8, 3);
}
