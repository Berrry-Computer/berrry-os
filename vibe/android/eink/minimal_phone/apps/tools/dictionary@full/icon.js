module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var pad = Math.floor(s * 0.06);
    var spine = t + 1;
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    // Book outline
    ctx.strokeRect(pad + spine, pad, w - pad * 2 - spine, h - pad * 2);
    // Spine
    ctx.fillRect(pad, pad, spine, h - pad * 2);
    // "Aa" text
    ctx.setFont(Math.floor(h * 0.35));
    var m = ctx.measureText('Aa');
    ctx.fillText('Aa', Math.floor((w - m.width) / 2) + Math.floor(spine / 2), Math.floor((h - m.height) / 2));
}
