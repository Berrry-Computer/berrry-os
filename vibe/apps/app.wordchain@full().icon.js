module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Two linked chain links (outline)
    var lw = Math.floor(s * 0.28), lh = Math.floor(s * 0.18);
    var gap = Math.floor(lw * 0.3);
    // Left link
    for (var i = 0; i < t; i++) ctx.strokeRect(cx - lw + i, cy - Math.floor(lh / 2) + i, lw - i * 2, lh - i * 2);
    // Right link (overlapping)
    for (var i = 0; i < t; i++) ctx.strokeRect(cx - gap + i, cy - Math.floor(lh / 2) + i, lw - i * 2, lh - i * 2);
    // "ABC" text below
    ctx.setFont(Math.floor(s * 0.2));
    var m = ctx.measureText('ABC');
    ctx.fillText('ABC', cx - Math.floor(m.width / 2), cy + Math.floor(s * 0.18));
}
