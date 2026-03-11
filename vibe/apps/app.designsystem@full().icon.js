export default function(ctx, env) {
    var w = env.w;
    var h = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.strokeRect(6, 6, w - 12, h - 12);
    for (var i = 0; i < 4; i++) {
      var tx = 6 + (i + 1) * Math.floor((w - 12) / 5);
      ctx.fillRect(tx, 6, 1, 8);
    }
    ctx.setFont(FONT.body);
    var m = ctx.measureText('Ds');
    ctx.fillText('Ds', Math.floor((w - m.width) / 2), Math.floor((h - m.height) / 2) + 4);
}
