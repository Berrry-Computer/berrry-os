module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var N = 4;                                  // 4x4 reads boldly even at 40px
    var t = Math.max(2, Math.round(s / 24));    // grid line thickness
    var gs = Math.floor((s * 0.84) / N);
    var span = N * gs;
    var ox = Math.floor((W - span) / 2);
    var oy = Math.floor((H - span) / 2);
    ctx.setColor('#000000');

    function cellX(c) { return ox + c * gs; }
    function cellY(r) { return oy + r * gs; }

    // Bold grid drawn as filled bars (crisp on e-ink)
    for (var r = 0; r <= N; r++) ctx.fillRect(ox, oy + r * gs, span + t, t);
    for (var c = 0; c <= N; c++) ctx.fillRect(ox + c * gs, oy, t, span + t);

    // Ship silhouette: filled rounded bar spanning two cells
    var pad = Math.max(2, Math.floor(gs * 0.22));
    var shx = cellX(1) + pad, shy = cellY(0) + pad;
    var shw = 2 * gs - 2 * pad, shh = gs - 2 * pad;
    if (ctx.fillRoundRect) ctx.fillRoundRect(shx, shy, shw, shh, Math.floor(shh / 2));
    else ctx.fillRect(shx, shy, shw, shh);

    // Focal hit: thick X struck through a lower cell
    var hi = Math.floor(gs * 0.22);
    var hx0 = cellX(2) + hi, hy0 = cellY(2) + hi;
    var hx1 = cellX(3) - hi, hy1 = cellY(3) - hi;
    ctx.setLineWidth(Math.max(3, Math.round(t * 1.6)));
    ctx.drawLine(hx0, hy0, hx1, hy1);
    ctx.drawLine(hx1, hy0, hx0, hy1);
    ctx.setLineWidth(1);

    // Miss ring — only when the tile is big enough to stay legible
    if (s >= 76) {
        var mi = Math.floor(gs * 0.26);
        var mcx = cellX(3) + Math.floor(gs / 2);
        var mcy = cellY(0) + Math.floor(gs / 2);
        ctx.setLineWidth(Math.max(2, Math.round(t * 1.1)));
        ctx.drawCircle(mcx, mcy, Math.floor(gs / 2) - mi);
        ctx.setLineWidth(1);
    }
}
