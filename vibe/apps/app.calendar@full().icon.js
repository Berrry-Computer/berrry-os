export default function(ctx, env) {
    var W = env.w;
    var H = env.h;
    var m = 4;
    ctx.setColor('#000000');
    ctx.strokeRect(m, m + 6, W - m * 2, H - m * 2 - 6);
    ctx.fillRect(m + 8, m, 4, 10);
    ctx.fillRect(W - m - 12, m, 4, 10);
    ctx.fillRect(m, m + 6, W - m * 2, 12);
    var gTop = m + 20;
    var gH = H - m - gTop;
    var gW = W - m * 2;
    for (var r = 1; r < 4; r++) {
      var ly = gTop + Math.floor(gH * r / 4);
      ctx.drawLine(m, ly, W - m, ly);
    }
    for (var c = 1; c < 3; c++) {
      var lx = m + Math.floor(gW * c / 3);
      ctx.drawLine(lx, gTop, lx, H - m);
    }
    ctx.setFont(FONT.body);
    var t = '31';
    var tm = ctx.measureText(t);
    ctx.fillText(t, W / 2 - tm.width / 2, H / 2 + 8);
}
