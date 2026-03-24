module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var hr = Math.floor(Math.min(w, h) * 0.14);
    var headY = cy - Math.floor(h * 0.14);
    ctx.drawCircle(cx, headY, hr);
    ctx.drawCircle(cx, headY, hr - 1);
    var br = Math.floor(Math.min(w, h) * 0.32);
    var bodyY = cy + Math.floor(h * 0.32);
    ctx.drawCircle(cx, bodyY, br);
    ctx.drawCircle(cx, bodyY, br - 1);
    ctx.setColor('#FFFFFF');
    var cutY = cy + Math.floor(h * 0.25);
    ctx.fillRect(cx - br - 2, cutY, br * 2 + 4, br + bodyY - cutY + 2);
    ctx.setColor('#000000');
    ctx.fillRect(cx - br, cutY, br * 2, 2);
}
