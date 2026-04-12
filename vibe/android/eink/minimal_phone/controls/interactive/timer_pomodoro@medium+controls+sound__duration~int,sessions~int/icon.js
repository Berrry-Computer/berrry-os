module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 4;
    var r = Math.floor(Math.min(w, h) * 0.30);
    ctx.drawCircle(cx, cy, r);
    ctx.drawCircle(cx, cy, r - 1);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(cx - 4, cy - r - 1, 8, 3);
    ctx.setColor('#000000');
    ctx.drawLine(cx - 4, cy - r + 1, cx, cy - r - 1);
    ctx.drawLine(cx + 4, cy - r + 1, cx, cy - r - 1);
    ctx.fillRect(cx - 1, cy - r - 7, 3, 7);
    ctx.drawLine(cx + 1, cy - r - 5, cx + 10, cy - r - 10);
    ctx.drawLine(cx + 10, cy - r - 10, cx + 10, cy - r - 5);
    ctx.drawLine(cx + 10, cy - r - 5, cx + 3, cy - r - 3);
    ctx.drawLine(cx - 1, cy - r - 5, cx - 8, cy - r - 10);
    ctx.drawLine(cx - 8, cy - r - 10, cx - 8, cy - r - 5);
    ctx.drawLine(cx - 8, cy - r - 5, cx - 2, cy - r - 3);
    ctx.drawLine(cx - Math.floor(r * 0.3), cy - Math.floor(r * 0.5), cx - Math.floor(r * 0.5), cy - Math.floor(r * 0.15));
}
