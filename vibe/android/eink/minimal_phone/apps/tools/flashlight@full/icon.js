module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    var bw = Math.floor(s * 0.16);
    var bh = Math.floor(s * 0.28);
    // Torch body (outline)
    var bodyY = cy - Math.floor(bh * 0.3);
    ctx.setLineWidth(t);
    ctx.strokeRect(cx - bw, bodyY, bw * 2, bh);
    // Beam lines (rays going up)
    var beamH = Math.floor(s * 0.2);
    var beamTop = bodyY - beamH;
    // Three rays
    ctx.drawLine(cx, beamTop, cx, bodyY);
    ctx.drawLine(cx - bw, bodyY, cx - bw - Math.floor(bw * 0.4), beamTop);
    ctx.drawLine(cx + bw, bodyY, cx + bw + Math.floor(bw * 0.4), beamTop);
    // Base
    var baseW = Math.floor(bw * 0.7);
    ctx.fillRect(cx - baseW, bodyY + bh, baseW * 2, t);
}
