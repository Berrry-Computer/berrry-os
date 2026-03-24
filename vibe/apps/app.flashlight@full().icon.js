module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 8));
    var bw = Math.floor(s * 0.16);
    var bh = Math.floor(s * 0.28);
    ctx.setColor('#000000');
    // Torch body
    ctx.fillRect(cx - bw, cy - Math.floor(bh * 0.4), bw * 2, bh);
    // Beam cone (filled with horizontal lines)
    var beamH = Math.floor(s * 0.22);
    var beamTop = cy - Math.floor(bh * 0.4) - beamH;
    var bodyTop = cy - Math.floor(bh * 0.4);
    for (var y = beamTop; y < bodyTop; y += 2) {
        var frac = (bodyTop - y) / beamH;
        var halfW = Math.floor(bw + frac * bw);
        ctx.fillRect(cx - halfW, y, halfW * 2, t);
    }
    // Beam top edge
    var topHalfW = bw * 2;
    ctx.fillRect(cx - topHalfW, beamTop, topHalfW * 2, t);
    // Base
    var baseW = Math.floor(bw * 0.7);
    ctx.fillRect(cx - baseW, cy - Math.floor(bh * 0.4) + bh, baseW * 2, Math.floor(s * 0.04));
}
