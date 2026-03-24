module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 10));
    var pad = Math.floor(s * 0.06);
    var spine = Math.floor(s * 0.08);
    ctx.setColor('#000000');
    // Book outline
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(pad + spine + i, pad + i, w - pad * 2 - spine - i * 2, h - pad * 2 - i * 2);
    }
    // Spine
    ctx.fillRect(pad, pad, spine + t, h - pad * 2);
    // "Aa" text
    ctx.setFont(Math.floor(h * 0.35));
    var m = ctx.measureText('Aa');
    ctx.fillText('Aa', Math.floor((w - m.width) / 2) + Math.floor(spine / 2), Math.floor((h - m.height) / 2));
}
