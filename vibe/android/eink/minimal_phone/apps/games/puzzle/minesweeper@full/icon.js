module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 25));
    ctx.setColor('#000000');
    // 3x3 grid
    var gx = W * 0.15, gy = H * 0.15;
    var gw = W * 0.7, gh = H * 0.7;
    var cw = gw / 3, ch = gh / 3;
    for (var r = 0; r < 3; r++)
        for (var c = 0; c < 3; c++)
            for (var i = 0; i < t; i++)
                ctx.strokeRect(gx + c * cw + i, gy + r * ch + i, cw - i * 2, ch - i * 2);
    // Mine in center cell
    var mcx = gx + 1.5 * cw, mcy = gy + 1.5 * ch;
    ctx.fillCircle(mcx, mcy, Math.min(cw, ch) * 0.25);
    // Number "1" in top-left cell
    ctx.setFont(FONT.small);
    var tm = ctx.measureText('1');
    ctx.fillText('1', gx + (cw - tm.width) / 2, gy + (ch - tm.height) / 2);
    // Flag in top-right cell
    var ftm = ctx.measureText('\u2691');
    ctx.fillText('\u2691', gx + 2 * cw + (cw - ftm.width) / 2, gy + (ch - ftm.height) / 2);
}
