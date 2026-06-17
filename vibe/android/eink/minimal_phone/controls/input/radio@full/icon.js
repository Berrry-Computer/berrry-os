module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 28));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    // Radio body
    var rw = Math.floor(s * 0.64), rh = Math.floor(s * 0.4);
    var rx = cx - Math.floor(rw / 2), ry = cy - Math.floor(rh / 2) + Math.floor(s * 0.05);
    for (var i = 0; i < t; i++) ctx.strokeRect(rx + i, ry + i, rw - i * 2, rh - i * 2);
    // Speaker circle
    var sr = Math.floor(s * 0.1);
    ctx.drawCircle(cx + Math.floor(rw * 0.18), ry + Math.floor(rh / 2), sr);
    ctx.fillCircle(cx + Math.floor(rw * 0.18), ry + Math.floor(rh / 2), Math.floor(sr * 0.4));
    // Dial lines
    var dlx = rx + Math.floor(rw * 0.1);
    var dlw = Math.floor(rw * 0.3);
    for (var i = 0; i < 3; i++) {
        var dly = ry + Math.floor(rh * 0.25) + i * Math.floor(rh * 0.2);
        ctx.drawLine(dlx, dly, dlx + dlw, dly);
    }
    // Antenna
    ctx.drawLine(rx + Math.floor(rw * 0.2), ry - Math.floor(s * 0.18), rx + Math.floor(rw * 0.2), ry);
    ctx.fillCircle(rx + Math.floor(rw * 0.2), ry - Math.floor(s * 0.18), Math.max(2, Math.floor(t / 2)));
}
