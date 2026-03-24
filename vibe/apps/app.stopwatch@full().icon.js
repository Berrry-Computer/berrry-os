module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 4;
    var r = Math.floor(Math.min(w, h) * 0.33);
    ctx.drawCircle(cx, cy, r);
    ctx.drawCircle(cx, cy, r - 1);
    var tl = 4;
    ctx.fillRect(cx - 1, cy - r + 2, 2, tl);
    ctx.fillRect(cx - 1, cy + r - tl - 2, 2, tl);
    ctx.fillRect(cx - r + 2, cy - 1, tl, 2);
    ctx.fillRect(cx + r - tl - 2, cy - 1, tl, 2);
    ctx.drawLine(cx, cy, cx + Math.floor(r * 0.45), cy - Math.floor(r * 0.45));
    ctx.drawLine(cx + 1, cy, cx + 1 + Math.floor(r * 0.45), cy - Math.floor(r * 0.45));
    ctx.drawLine(cx, cy, cx, cy - Math.floor(r * 0.55));
    ctx.drawLine(cx + 1, cy, cx + 1, cy - Math.floor(r * 0.55));
    ctx.fillCircle(cx, cy, 2);
    ctx.fillRect(cx - 3, cy - r - 6, 6, 5);
    ctx.drawLine(cx - 6, cy - r - 2, cx - 3, cy - r - 6);
    ctx.drawLine(cx + 6, cy - r - 2, cx + 3, cy - r - 6);
}
