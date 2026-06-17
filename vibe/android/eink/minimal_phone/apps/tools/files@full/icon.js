module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var fw = Math.floor(s * 0.64);
    var fh = Math.floor(s * 0.48);
    var fx = cx - Math.floor(fw / 2);
    var fy = cy - Math.floor(fh / 2) + 2;
    var tab = Math.floor(fw * 0.38);
    var tabH = Math.floor(fh * 0.2);
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(fx + i, fy - tabH + i, tab - i * 2, tabH - i * 2);
        ctx.strokeRect(fx + i, fy + i, fw - i * 2, fh - i * 2);
    }
}
