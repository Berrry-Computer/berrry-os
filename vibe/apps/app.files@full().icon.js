module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    var fw = Math.floor(s * 0.6);
    var fh = Math.floor(s * 0.44);
    var fx = cx - Math.floor(fw / 2);
    var fy = cy - Math.floor(fh / 2) + 2;
    var tab = Math.floor(fw * 0.35);
    var tabH = Math.floor(fh * 0.18);
    ctx.strokeRect(fx, fy - tabH, tab, tabH);
    ctx.strokeRect(fx, fy, fw, fh);
}
