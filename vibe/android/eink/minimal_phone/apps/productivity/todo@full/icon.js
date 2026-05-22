module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);

    // List paper background
    var pw = Math.floor(w * 0.72), ph = Math.floor(h * 0.78);
    var px = cx - Math.floor(pw / 2), py = cy - Math.floor(ph / 2);
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(px + i, py + i, pw - i * 2, ph - i * 2);
    }

    // Three rows: ☑ ☑ ☐ pattern
    var rowGap = Math.floor(ph / 4);
    var checkSize = Math.floor(ph * 0.16);
    var lineStart = px + Math.floor(pw * 0.12) + checkSize + Math.floor(checkSize * 0.4);
    var lineRight = px + pw - Math.floor(pw * 0.12);
    var checkX = px + Math.floor(pw * 0.12);

    ctx.setLineWidth(t);
    for (var r = 0; r < 3; r++) {
        var ry = py + rowGap * (r + 1) - Math.floor(checkSize / 2);
        // Checkbox
        ctx.strokeRect(checkX, ry, checkSize, checkSize);
        if (r < 2) {
            // Checkmark
            var midY = ry + Math.floor(checkSize / 2);
            ctx.drawLine(checkX + Math.floor(checkSize * 0.2), midY, checkX + Math.floor(checkSize * 0.45), ry + checkSize - Math.floor(checkSize * 0.2));
            ctx.drawLine(checkX + Math.floor(checkSize * 0.45), ry + checkSize - Math.floor(checkSize * 0.2), checkX + Math.floor(checkSize * 0.95), ry + Math.floor(checkSize * 0.1));
        }
        // Text line
        var lineW = r === 2 ? Math.floor((lineRight - lineStart) * 0.6) : (lineRight - lineStart);
        ctx.fillRect(lineStart, ry + Math.floor(checkSize / 2) - Math.floor(t / 2), lineW, t);
        // Strikethrough on done rows
        if (r < 2) {
            ctx.fillRect(lineStart, ry + Math.floor(checkSize / 2) - Math.floor(t / 2), lineW, t);
        }
    }
    ctx.setLineWidth(1);
}
