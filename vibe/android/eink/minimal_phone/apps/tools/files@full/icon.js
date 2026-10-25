module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var fw = Math.floor(s * 0.72);
    var fh = Math.floor(s * 0.54);
    var fx = cx - Math.floor(fw / 2);
    var fy = cy - Math.floor(fh / 2) + 2;
    var tab = Math.floor(fw * 0.38);
    var tabH = Math.floor(fh * 0.2);
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    ctx.fillRect(fx, fy - tabH, tab, tabH + t);
    ctx.strokeRect(fx, fy, fw, fh);
}
