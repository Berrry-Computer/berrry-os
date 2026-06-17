module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    // Outline note head and stem, keeping the same note shape.
    var nr = Math.floor(s * 0.1);
    ctx.drawCircle(cx - Math.floor(s * 0.06), cy + Math.floor(s * 0.12), nr);
    // Stem
    var stemX = cx - Math.floor(s * 0.06) + nr;
    ctx.drawLine(stemX, cy - Math.floor(s * 0.22), stemX, cy + Math.floor(s * 0.12));
    // Flag
    ctx.drawLine(stemX, cy - Math.floor(s * 0.22), stemX + Math.floor(s * 0.14), cy - Math.floor(s * 0.22));
    ctx.drawLine(stemX + Math.floor(s * 0.14), cy - Math.floor(s * 0.22), stemX + Math.floor(s * 0.14), cy - Math.floor(s * 0.10));
}
