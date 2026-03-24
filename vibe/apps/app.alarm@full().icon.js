module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 2;
    var r = Math.floor(Math.min(w, h) * 0.30);
    ctx.drawCircle(cx, cy, r);
    ctx.drawCircle(cx, cy, r - 1);
    ctx.drawCircle(cx, cy - r - 4, 4);
    ctx.fillCircle(cx, cy + r + 2, 3);
}
