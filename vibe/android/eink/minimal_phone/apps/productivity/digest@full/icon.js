module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 25));
    var m = Math.floor(s * 0.12);

    var x = m, y = m;
    var w = W - m * 2, h = H - m * 2;

    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    ctx.strokeRect(x, y, w, h);

    // Solid header band = the day the digest is for.
    var headH = Math.floor(h * 0.2);
    ctx.fillRect(x, y, w, headH);

    var innerL = x + Math.floor(w * 0.12);
    var innerR = x + w - Math.floor(w * 0.12);
    var rowGap = Math.floor((h - headH) / 4);
    var mark = Math.floor(rowGap * 0.5);

    for (var r = 0; r < 3; r++) {
        var cy = y + headH + rowGap * (r + 1) - Math.floor(rowGap / 2);
        if (r === 0) {
            // Event row: bullet.
            ctx.fillCircle(innerL + Math.floor(mark / 2), cy, Math.max(2, Math.floor(mark / 2.6)));
        } else {
            // Task rows: checkbox.
            ctx.strokeRect(innerL, cy - Math.floor(mark / 2), mark, mark);
        }
        var lineX = innerL + mark + Math.floor(mark * 0.5);
        var lineW = (r === 2 ? Math.floor((innerR - lineX) * 0.62) : innerR - lineX);
        ctx.fillRect(lineX, cy - Math.floor(t / 2), lineW, t);
    }
    ctx.setLineWidth(1);
};
