export default function(ctx, env) {
    var w = env.w;
    var h = env.h;
    var pad = 4;
    ctx.setColor('#000000');
    ctx.strokeRect(pad + 2, pad, w - pad * 2 - 2, h - pad * 2);
    ctx.drawLine(pad + 6, pad, pad + 6, h - pad);
    ctx.setFont(Math.floor(h * 0.35));
    var m = ctx.measureText('Aa');
    ctx.fillText('Aa', Math.floor((w - m.width) / 2) + 2, Math.floor((h - m.height) / 2));
}
