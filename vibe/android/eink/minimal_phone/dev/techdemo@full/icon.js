// Erlenmeyer flask, half full. Built as one outer polygon with a white inner
// polygon inset by exactly the stroke weight (slanted sides are offset along
// their normal), so the neck and body meet without a gap; integer coordinates
// mirrored about the tile's pixel boundary.
module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2);
    var hw = Math.round(s * 0.08);           // neck inner half-width
    var bh = Math.round(s * 0.3);            // body outer half-width at the base
    var top = Math.round(h / 2 - s * 0.34), shoulder = Math.round(h / 2 - s * 0.06);
    var bottom = Math.round(h / 2 + s * 0.34);
    var k = (bh - hw - t) / (bottom - shoulder);   // outer side: dx per dy
    var off = t * Math.sqrt(1 + k * k);
    function xo(y) { return hw + t + (y - shoulder) * k; }       // outer edge
    function xi(y) { return xo(y) - off; }                         // inner edge
    var ys = shoulder + (off - t) / k;                             // inner shoulder

    ctx.setColor('#000000');
    ctx.fillPolygon([cx - hw - t, top, cx + hw + t, top, cx + hw + t, shoulder,
                     cx + bh, bottom, cx - bh, bottom, cx - hw - t, shoulder]);
    ctx.setColor('#FFFFFF');
    ctx.fillPolygon([cx - hw, top, cx + hw, top, cx + hw, ys,
                     cx + xi(bottom - t), bottom - t, cx - xi(bottom - t), bottom - t, cx - hw, ys]);
    ctx.setColor('#000000');
    // Liquid up to ~45% of the body.
    var yl = Math.round(bottom - t - (bottom - t - ys) * 0.45);
    ctx.fillPolygon([cx - xi(yl), yl, cx + xi(yl), yl,
                     cx + xi(bottom - t), bottom - t, cx - xi(bottom - t), bottom - t]);
    // Lip.
    ctx.fillRect(cx - hw - 2 * t, top, 2 * (hw + 2 * t), t);
};
