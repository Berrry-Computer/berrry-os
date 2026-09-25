module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 22));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    ctx.setLineWidth(t);

    // A pointy-top hex (the battlefield motif) centered a touch low.
    var hs = Math.floor(s * 0.42);
    var hx = cx - Math.floor(hs / 2);
    var hy = cy - Math.floor(hs / 2) + Math.floor(s * 0.1);
    var hw = hs * 0.5, q = hs * 0.25;
    ctx.drawLine(hx + hw, hy, hx + hs, hy + q);
    ctx.drawLine(hx + hs, hy + q, hx + hs, hy + hs - q);
    ctx.drawLine(hx + hs, hy + hs - q, hx + hw, hy + hs);
    ctx.drawLine(hx + hw, hy + hs, hx, hy + hs - q);
    ctx.drawLine(hx, hy + hs - q, hx, hy + q);
    ctx.drawLine(hx, hy + q, hx + hw, hy);

    // Sword rising out of the hex — blade, crossguard, pommel.
    var bladeTop = cy - Math.floor(s * 0.42);
    var bladeH = Math.floor(s * 0.34);
    ctx.fillRect(cx - Math.floor(t / 2), bladeTop, t, bladeH);
    var crossW = Math.floor(s * 0.26);
    ctx.fillRect(cx - Math.floor(crossW / 2), bladeTop + bladeH - t, crossW, t);
    // Blade tip
    ctx.fillPolygon([
        cx - Math.floor(t / 2), bladeTop,
        cx + Math.ceil(t / 2), bladeTop,
        cx, bladeTop - Math.floor(s * 0.06)
    ]);
}
