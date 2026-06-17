module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    // Keyboard outline
    var kw = Math.floor(s * 0.7), kh = Math.floor(s * 0.4);
    var kx = cx - Math.floor(kw / 2), ky = cy - Math.floor(kh / 2);
    for (var i = 0; i < t; i++) ctx.strokeRect(kx + i, ky + i, kw - i * 2, kh - i * 2);
    // Key rows
    var pad = Math.floor(kw * 0.08);
    var rowH = Math.floor((kh - pad * 2) / 3);
    var keyGap = Math.floor(s * 0.03);
    for (var r = 0; r < 3; r++) {
        var cols = r === 2 ? 3 : 4;
        var ry = ky + pad + r * rowH + Math.floor((rowH - keyGap) / 2);
        var keyW = Math.floor((kw - pad * 2 - (cols - 1) * keyGap) / cols);
        for (var c = 0; c < cols; c++) {
            var keyX = kx + pad + c * (keyW + keyGap);
            ctx.drawLine(keyX, ry + Math.floor(keyGap / 2), keyX + keyW, ry + Math.floor(keyGap / 2));
        }
    }
}
