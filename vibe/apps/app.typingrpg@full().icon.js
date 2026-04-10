module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Sword (vertical)
    var sLen = Math.floor(s * 0.5);
    ctx.fillRect(cx - Math.floor(t / 2), cy - Math.floor(sLen * 0.6), t, sLen);
    // Crossguard
    var cw = Math.floor(s * 0.22);
    ctx.fillRect(cx - Math.floor(cw / 2), cy - Math.floor(sLen * 0.15), cw, t);
    // Pommel
    ctx.fillCircle(cx, cy + Math.floor(sLen * 0.4), t + 1);
    // "T" letter on blade
    ctx.setFont(Math.floor(s * 0.22));
    var m = ctx.measureText('T');
    ctx.fillText('T', cx - Math.floor(m.width / 2), cy - Math.floor(sLen * 0.45));
}
