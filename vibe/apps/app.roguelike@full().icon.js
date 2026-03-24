module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var pad = 4;
    ctx.setColor('#000000');
    ctx.fillRect(pad, pad, W - pad * 2, H - pad * 2);
    ctx.setColor('#FFFFFF');
    ctx.setFont(Math.floor(H * 0.5));
    centerText(ctx, '@', H * 0.25, W);
}
