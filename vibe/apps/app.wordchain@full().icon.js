module.exports = function(ctx, env) {
    var W = env.w;
    var H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setFont(FONT.title);
    centerText(ctx, 'A\u2192B', H / 2 - FONT.title / 2, W);
    ctx.setFont(FONT.small);
    ctx.setColor('#444444');
    centerText(ctx, 'Word Chain', H / 2 + FONT.small, W);
}
