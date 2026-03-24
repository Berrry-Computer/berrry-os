module.exports = function(ctx, env) {
    var w = env.w, h = env.h, pad = 6;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.strokeRect(pad, pad, w - pad * 2, h - pad * 2);
    ctx.fillRect(pad, pad, w - pad * 2, 10);
    ctx.setFont(12);
    ctx.fillText('>_', pad + 6, pad + 26);
}
