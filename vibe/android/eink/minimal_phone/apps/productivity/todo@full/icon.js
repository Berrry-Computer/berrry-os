module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);

    // Set the colour: an icon inherits whatever the caller drew last.
    ctx.setColor('#000000');

    // List paper background
    var pw = Math.floor(w * 0.72), ph = Math.floor(h * 0.78);
    var px = cx - Math.floor(pw / 2), py = cy - Math.floor(ph / 2);
    ctx.setLineWidth(t);
    ctx.strokeRect(px, py, pw, ph);

    // Three rows: ☑ ☑ ☐ pattern
    var rowGap = Math.floor(ph / 4);
    var checkSize = Math.floor(ph * 0.2);
    var lineStart = px + Math.floor(pw * 0.12) + checkSize + Math.floor(checkSize * 0.4);
    var lineRight = px + pw - Math.floor(pw * 0.12);
    var checkX = px + Math.floor(pw * 0.12);

    for (var r = 0; r < 3; r++) {
        var ry = py + rowGap * (r + 1) - Math.floor(checkSize / 2);
        // Checkbox: done rows are a solid box with a white tick (a stroked
        // tick inside a ~10px box closed up into a blob at launcher size).
        if (r < 2) {
            ctx.fillRect(checkX, ry, checkSize, checkSize);
            ctx.setColor('#FFFFFF');
            var u = checkSize / 10;
            ctx.fillPolygon([
                checkX + 2 * u, ry + 5 * u,  checkX + 4 * u, ry + 7 * u,  checkX + 8 * u, ry + 3 * u,
                checkX + 8 * u, ry + 5 * u,  checkX + 4 * u, ry + 9 * u,  checkX + 2 * u, ry + 7 * u
            ]);
            ctx.setColor('#000000');
        } else {
            ctx.strokeRect(checkX, ry, checkSize, checkSize);
        }
        // Text line
        var lineW = r === 2 ? Math.floor((lineRight - lineStart) * 0.6) : (lineRight - lineStart);
        ctx.fillRect(lineStart, ry + Math.floor(checkSize / 2) - Math.floor(t / 2), lineW, t);
    }
    ctx.setLineWidth(1);
}
