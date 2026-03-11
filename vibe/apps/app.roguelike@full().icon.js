export default function(ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#000000');
    ctx.setColor('#FFFFFF');
    ctx.setFont(Math.floor(H * 0.55));
    centerText(ctx, '@', H * 0.62, W);
    ctx.setFont(Math.floor(H * 0.18));
    centerText(ctx, 'ROGUE', H * 0.92, W);
}
