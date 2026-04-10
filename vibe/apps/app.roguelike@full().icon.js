module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    // Shield outline
    var sw = Math.floor(s * 0.5), sh = Math.floor(s * 0.6);
    var sx = cx - Math.floor(sw / 2), sy = cy - Math.floor(sh / 2);
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(sx + i, sy + i, sw - i * 2, Math.floor(sh * 0.7) - i * 2);
    }
    // Shield point
    for (var i = 0; i < t; i++) {
        ctx.drawLine(sx + i, sy + Math.floor(sh * 0.7) - 1, cx, sy + sh - i);
        ctx.drawLine(cx, sy + sh - i, sx + sw - 1 - i, sy + Math.floor(sh * 0.7) - 1);
    }
    // @ symbol
    ctx.setFont(Math.floor(s * 0.3));
    var m = ctx.measureText('@');
    ctx.fillText('@', cx - Math.floor(m.width / 2), cy - Math.floor(s * 0.05));
}
