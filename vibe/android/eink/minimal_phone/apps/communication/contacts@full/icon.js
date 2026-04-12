module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var hr = Math.floor(s * 0.14);
    var headY = cy - Math.floor(h * 0.14);
    for (var i = 0; i < t; i++) ctx.drawCircle(cx, headY, hr - i);
    var br = Math.floor(s * 0.32);
    var bodyY = cy + Math.floor(h * 0.32);
    for (var i = 0; i < t; i++) ctx.drawCircle(cx, bodyY, br - i);
    ctx.setColor('#FFFFFF');
    var cutY = cy + Math.floor(h * 0.25);
    ctx.fillRect(cx - br - 2, cutY, br * 2 + 4, br + bodyY - cutY + 2);
    ctx.setColor('#000000');
    ctx.fillRect(cx - br, cutY, br * 2, t);
}
