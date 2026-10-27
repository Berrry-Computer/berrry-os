// 3x3 minefield: a "1", a mine, a flag. Cells are whole pixels; the flag and
// mine are drawn shapes (the U+2691 flag glyph rendered as a 3px speck).
module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 25));
    var c = Math.round(s * 0.7 / 3);                 // cell size
    var gx = Math.floor((W - 3 * c) / 2), gy = Math.floor((H - 3 * c) / 2);
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    // Outer frame plus single-weight dividers (stroking each cell doubled the
    // inner walls, since strokeRect strokes inside its rect).
    ctx.strokeRect(gx, gy, 3 * c, 3 * c);
    var h0 = Math.floor(t / 2);
    for (var k = 1; k < 3; k++) {
        ctx.fillRect(gx + k * c - h0, gy, t, 3 * c);
        ctx.fillRect(gx, gy + k * c - h0, 3 * c, t);
    }
    // Mine in the centre cell: disc plus a cross of spikes.
    var mcx = gx + Math.floor(1.5 * c), mcy = gy + Math.floor(1.5 * c);
    var mr = Math.max(3, Math.round(c * 0.19)), sp = Math.round(c * 0.36);
    ctx.fillCircle(mcx, mcy, mr);
    ctx.fillRect(mcx - Math.floor(t / 2), mcy - sp, t, sp * 2);
    ctx.fillRect(mcx - sp, mcy - Math.floor(t / 2), sp * 2, t);

    // "1" in the top-left cell, fake-bolded so it holds up at 72px.
    var fs = Math.floor(c * 0.8);
    ctx.setFont(fs);
    var tm = ctx.measureText('1');
    var nx = Math.round(gx + (c - tm.width) / 2), ny = Math.round(gy + (c - fs) / 2);
    ctx.fillText('1', nx, ny);
    ctx.fillText('1', nx + 1, ny);

    // Flag in the top-right cell: pole left of centre, pennant flying right,
    // foot underneath (a left-flying pennant read as another "1").
    var fx0 = gx + 2 * c, inset = Math.round(c * 0.24);
    var pole = fx0 + Math.round(c * 0.36);
    var top = gy + inset, bot = gy + c - inset;
    ctx.fillRect(pole, top, t, bot - top);
    var pw = Math.round(c * 0.34), ph = Math.round(c * 0.34);
    ctx.fillPolygon([pole + t, top, pole + t + pw, top + Math.round(ph / 2), pole + t, top + ph]);
    ctx.fillRect(pole - Math.round(c * 0.14), bot - t, Math.round(c * 0.28) + t, t);
    ctx.setLineWidth(1);
}
