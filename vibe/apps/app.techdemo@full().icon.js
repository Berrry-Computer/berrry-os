module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Concentric circles (outline style)
    var r1 = Math.floor(s * 0.36);
    var r2 = Math.floor(s * 0.24);
    var r3 = Math.floor(s * 0.12);
    for (var i = 0; i < t; i++) ctx.drawCircle(cx, cy, r1 - i);
    for (var i = 0; i < t; i++) ctx.drawCircle(cx, cy, r2 - i);
    for (var i = 0; i < t; i++) ctx.drawCircle(cx, cy, r3 - i);
    ctx.fillCircle(cx, cy, t + 1);
}
