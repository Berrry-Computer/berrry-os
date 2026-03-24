module.exports = function(ctx, env) {
    var w = env.w;
    var h = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var cx = Math.floor(w / 2);
    var cy = Math.floor(h / 2);
    var r = Math.floor(Math.min(w, h) / 2) - 12;
    ctx.fillCircle(cx, cy, r);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, r - 4);
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, r - 8);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, r - 12);
}
