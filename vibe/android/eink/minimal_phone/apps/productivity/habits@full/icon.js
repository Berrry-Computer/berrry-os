module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(W / 2), cy = Math.floor(H / 2);
    var boxS = Math.floor(W * 0.15);
    var rowGap = Math.floor(H * 0.22);
    var startY = cy - rowGap;
    var bx = cx - Math.floor(W * 0.3);
    var lineX = bx + boxS + Math.floor(W * 0.08);
    var lineW = Math.floor(W * 0.35);
    for (var i = 0; i < 3; i++) {
        var ry = startY + i * rowGap - Math.floor(boxS / 2);
        ctx.setColor('#000000');
        ctx.fillRect(bx, ry, boxS, boxS);
        // Checkmark (thick)
        ctx.setColor('#FFFFFF');
        var cm1x = bx + Math.floor(boxS * 0.2);
        var cm1y = ry + Math.floor(boxS * 0.5);
        var cm2x = bx + Math.floor(boxS * 0.4);
        var cm2y = ry + Math.floor(boxS * 0.75);
        var cm3x = bx + boxS - Math.floor(boxS * 0.2);
        var cm3y = ry + Math.floor(boxS * 0.25);
        for (var j = 0; j < t; j++) {
            ctx.drawLine(cm1x, cm1y + j, cm2x, cm2y + j);
            ctx.drawLine(cm2x, cm2y + j, cm3x, cm3y + j);
        }
        // Text line placeholder
        ctx.setColor('#000000');
        ctx.fillRect(lineX, startY + i * rowGap - Math.floor(t / 2), lineW, t + 1);
    }
}
