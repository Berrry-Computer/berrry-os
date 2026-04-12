module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Note head
    var nr = Math.floor(s * 0.1);
    ctx.fillCircle(cx - Math.floor(s * 0.06), cy + Math.floor(s * 0.12), nr);
    // Stem
    var stemX = cx - Math.floor(s * 0.06) + nr;
    ctx.fillRect(stemX - t, cy - Math.floor(s * 0.22), t, Math.floor(s * 0.34) + nr);
    // Flag
    ctx.fillRect(stemX, cy - Math.floor(s * 0.22), Math.floor(s * 0.14), t);
    ctx.fillRect(stemX + Math.floor(s * 0.14) - t, cy - Math.floor(s * 0.22), t, Math.floor(s * 0.12));
}
