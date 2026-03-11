export default function(ctx, env) {
    var W = env.w;
    var H = env.h;
    var cx = Math.floor(W / 2);
    var cy = Math.floor(H / 2);
    var boxS = Math.floor(W * 0.15);
    var rowGap = Math.floor(H * 0.22);
    var startY = cy - rowGap;
    var bx = cx - Math.floor(W * 0.3);
    var lineX = bx + boxS + Math.floor(W * 0.08);
    var lineW = Math.floor(W * 0.35);
    for (var i = 0; i < 3; i++) {
      var ry = startY + i * rowGap - Math.floor(boxS / 2);
      ctx.fillRect(bx, ry, boxS, boxS);
      ctx.setColor('#FFFFFF');
      var s = Math.floor(boxS * 0.2);
      ctx.drawLine(bx + s, ry + Math.floor(boxS * 0.5), bx + Math.floor(boxS * 0.4), ry + Math.floor(boxS * 0.75));
      ctx.drawLine(bx + Math.floor(boxS * 0.4), ry + Math.floor(boxS * 0.75), bx + boxS - s, ry + Math.floor(boxS * 0.25));
      ctx.setColor('#000000');
      ctx.fillRect(lineX, startY + i * rowGap - 1, lineW, 3);
    }
}
