module.exports = function(ctx, env) {
    var w = env.w, h = env.h, pad = 6;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    ctx.strokeRect(pad, pad, w - pad * 2, h - pad * 2);
    ctx.fillRect(pad, pad, w - pad * 2, 10);
    ctx.setFont(12);
    ctx.fillText('>_', pad + 6, pad + 26);
}
