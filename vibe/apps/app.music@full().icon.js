module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2);
    var cy = Math.floor(h / 2) + 4;
    ctx.fillCircle(cx - 2, cy + 6, 6);
    ctx.fillRect(cx + 3, cy - 12, 2, 18);
    ctx.fillRect(cx + 3, cy - 12, 8, 3);
    ctx.fillRect(cx + 9, cy - 12, 2, 7);
}
