module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Book shape
    var bw = Math.floor(s * 0.55), bh = Math.floor(s * 0.7);
    var bx = cx - Math.floor(bw / 2), by = cy - Math.floor(bh / 2);
    for (var i = 0; i < t; i++) ctx.strokeRect(bx + i, by + i, bw - i * 2, bh - i * 2);
    // Spine
    ctx.fillRect(bx, by, t + 1, bh);
    // Text lines
    var lx = bx + Math.floor(bw * 0.18);
    var lw = Math.floor(bw * 0.65);
    for (var i = 0; i < 4; i++) {
        var ly = by + Math.floor(bh * 0.2) + i * Math.floor(bh * 0.17);
        ctx.fillRect(lx, ly, i === 3 ? Math.floor(lw * 0.6) : lw, t);
    }
}
