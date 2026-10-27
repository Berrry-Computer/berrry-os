// Three fanned cards with a drawn spade on the front one. The spade used to be
// a font glyph that came out a few pixels tall at launcher size (and depends on
// the fallback font having U+2660); now it is circles + polygons sized from the
// card. All card edges sit on whole pixels.
module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 25));
    var cw = Math.round(W * 0.5), ch = Math.round(H * 0.7);
    var dx = Math.round(W * 0.1), dy = Math.round(H * 0.05);
    var x0 = Math.round(W * 0.15), y0 = Math.round(H * 0.1);
    ctx.setLineWidth(t);
    for (var i = 0; i < 3; i++) {
        var x = x0 + i * dx, y = y0 + i * dy;
        ctx.setColor('#FFFFFF');
        ctx.fillRect(x, y, cw, ch);
        ctx.setColor('#000000');
        ctx.strokeRect(x, y, cw, ch);
    }
    // Spade on the front card: two lobes, a pointed top, a flared stem.
    var fx = x0 + 2 * dx, fy = y0 + 2 * dy;
    var scx = fx + cw / 2, scy = fy + Math.round(ch * 0.5);
    var rr = Math.max(3, Math.round(cw * 0.13));       // lobe radius
    var ly = scy + Math.round(rr * 0.3);                // lobe centre row
    ctx.fillCircle(scx - rr, ly, rr);
    ctx.fillCircle(scx + rr, ly, rr);
    ctx.fillPolygon([scx, ly - Math.round(rr * 2.6), scx + rr * 2, ly, scx - rr * 2, ly]);
    ctx.fillPolygon([scx, ly, scx + rr, ly + Math.round(rr * 2.2), scx - rr, ly + Math.round(rr * 2.2)]);
    ctx.setLineWidth(1);
}
