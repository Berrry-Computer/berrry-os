module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor(THEME.ink);
    ctx.setLineWidth(t);
    // Radio body
    var rw = Math.floor(s * 0.74), rh = Math.floor(s * 0.48);
    var rx = cx - Math.floor(rw / 2), ry = cy - Math.floor(rh / 2) + Math.floor(s * 0.05);
    ctx.strokeRect(rx, ry, rw, rh);
    // Speaker circle
    var sr = Math.floor(s * 0.13);
    ctx.drawCircle(cx + Math.floor(rw * 0.18), ry + Math.floor(rh / 2), sr);
    ctx.fillCircle(cx + Math.floor(rw * 0.18), ry + Math.floor(rh / 2), Math.floor(sr * 0.4));
    // Dial lines
    var dlx = rx + Math.floor(rw * 0.1);
    var dlw = Math.floor(rw * 0.3);
    for (var i = 0; i < 3; i++) {
        var dly = ry + Math.floor(rh * 0.25) + i * Math.floor(rh * 0.2);
        ctx.fillRect(dlx, dly, dlw, t);
    }
    // Antenna
    var ax = rx + Math.floor(rw * 0.2);
    ctx.drawLine(ax, ry - Math.floor(s * 0.18), ax, ry);
    ctx.fillCircle(ax, ry - Math.floor(s * 0.18), Math.max(2, Math.floor(t / 2)));
}
