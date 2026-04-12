module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 25));
    var m = Math.floor(s * 0.06);
    ctx.setColor('#000000');
    // Calendar outline
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(m + i, m + Math.floor(s * 0.08) + i, W - m * 2 - i * 2, H - m * 2 - Math.floor(s * 0.08) - i * 2);
    }
    // Binding pins
    var pinW = Math.max(2, Math.floor(s * 0.05));
    var pinH = Math.floor(s * 0.12);
    ctx.fillRect(m + Math.floor(s * 0.12), m, pinW, pinH);
    ctx.fillRect(W - m - Math.floor(s * 0.12) - pinW, m, pinW, pinH);
    // Header bar
    ctx.fillRect(m, m + Math.floor(s * 0.08), W - m * 2, Math.floor(s * 0.15));
    // Grid lines
    var gTop = m + Math.floor(s * 0.25);
    var gH = H - m - gTop;
    var gW = W - m * 2;
    for (var r = 1; r < 4; r++) {
        var ly = gTop + Math.floor(gH * r / 4);
        ctx.fillRect(m, ly, gW, t);
    }
    for (var c = 1; c < 3; c++) {
        var lx = m + Math.floor(gW * c / 3);
        ctx.fillRect(lx, gTop, t, gH);
    }
    // Day number
    ctx.setFont(FONT.body);
    var txt = '31';
    var tm = ctx.measureText(txt);
    ctx.fillText(txt, W / 2 - tm.width / 2, H / 2 + Math.floor(s * 0.1));
}
