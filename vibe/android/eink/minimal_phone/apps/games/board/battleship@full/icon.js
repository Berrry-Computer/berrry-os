module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 25));
    ctx.setColor('#000000');
    var gs = Math.floor(s / 6);
    var ox = Math.floor((W - 5 * gs) / 2);
    var oy = Math.floor((H - 5 * gs) / 2);
    // Grid
    for (var r = 0; r <= 5; r++) {
        ctx.fillRect(ox, oy + r * gs, 5 * gs, t);
    }
    for (var c = 0; c <= 5; c++) {
        ctx.fillRect(ox + c * gs, oy, t, 5 * gs);
    }
    // X mark in center cell
    var mx = ox + 2 * gs + Math.floor(gs * 0.2);
    var my = oy + 2 * gs + Math.floor(gs * 0.2);
    var ms = Math.floor(gs * 0.6);
    for (var i = 0; i < t; i++) {
        ctx.drawLine(mx + i, my, mx + ms + i, my + ms);
        ctx.drawLine(mx + ms + i, my, mx + i, my + ms);
    }
    // Hit dots
    var dotR = Math.max(2, Math.floor(gs * 0.2));
    ctx.fillCircle(ox + 1 * gs + Math.floor(gs / 2), oy + 1 * gs + Math.floor(gs / 2), dotR);
    ctx.fillCircle(ox + 3 * gs + Math.floor(gs / 2), oy + 3 * gs + Math.floor(gs / 2), dotR);
}
