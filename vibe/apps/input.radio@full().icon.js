module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2);
    var cy = Math.floor(h / 2);

    // Radio body
    ctx.strokeRect(cx - 18, cy - 8, 36, 22);

    // Speaker circle
    ctx.drawCircle(cx + 6, cy + 3, 7);
    ctx.fillCircle(cx + 6, cy + 3, 3);

    // Dial lines
    ctx.fillRect(cx - 14, cy - 3, 14, 2);
    ctx.fillRect(cx - 14, cy + 2, 14, 2);
    ctx.fillRect(cx - 14, cy + 7, 14, 2);

    // Antenna
    ctx.fillRect(cx - 10, cy - 20, 2, 12);
    ctx.fillCircle(cx - 9, cy - 20, 2);
}
