export default function(ctx, env) {
    var w = env.w;
    var h = env.h;
    var cx = w / 2;
    var cy = h / 2;
    ctx.setColor('#000000');
    ctx.fillRect(cx - 6, cy - 8, 12, 20);
    ctx.drawLine(cx - 6, cy - 8, cx - 12, cy - 18);
    ctx.drawLine(cx + 6, cy - 8, cx + 12, cy - 18);
    ctx.drawLine(cx - 12, cy - 18, cx + 12, cy - 18);
    ctx.fillRect(cx - 4, cy + 12, 8, 3);
}
