// Hex tile with a town on its top corner and a road down one side
module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var R = s * 0.40, cx = W / 2, cy = H / 2 + s * 0.04;
    var t = Math.max(2, Math.round(s / 26));
    var pts = [], i;
    for (i = 0; i < 6; i++) {
        var a = Math.PI / 180 * (60 * i - 90);
        pts.push(Math.round(cx + Math.cos(a) * R), Math.round(cy + Math.sin(a) * R));
    }
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    for (i = 0; i < 12; i += 2) ctx.drawLine(pts[i], pts[i + 1], pts[(i + 2) % 12], pts[(i + 3) % 12]);
    // road: thick bar along the lower-left edge
    ctx.setLineWidth(t * 2);
    ctx.drawLine(pts[6], pts[7], pts[8], pts[9]);
    ctx.setLineWidth(1);
    // number token
    ctx.fillCircle(Math.round(cx), Math.round(cy), Math.round(R * 0.32));
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(Math.round(cx), Math.round(cy), Math.round(R * 0.32) - t);
    ctx.setColor('#000000');
    var d = Math.max(2, Math.round(R * 0.07));
    ctx.fillCircle(Math.round(cx - d * 2), Math.round(cy), d);
    ctx.fillCircle(Math.round(cx), Math.round(cy), d);
    ctx.fillCircle(Math.round(cx + d * 2), Math.round(cy), d);
    // town on the top corner
    var x = pts[0], y = pts[1], z = R * 0.26;
    ctx.fillPolygon([x - z, y + z * 0.8, x - z, y - z * 0.1, x, y - z, x + z, y - z * 0.1, x + z, y + z * 0.8]);
};
