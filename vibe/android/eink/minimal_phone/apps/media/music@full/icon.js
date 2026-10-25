// Two beamed eighth notes, filled heads.
module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 20));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    var nr = Math.floor(s * 0.11);
    var lx = cx - Math.floor(s * 0.2), rx = cx + Math.floor(s * 0.18);
    var ly = cy + Math.floor(s * 0.24), ry = cy + Math.floor(s * 0.16);
    ctx.fillCircle(lx, ly, nr);
    ctx.fillCircle(rx, ry, nr);
    // Stems rise from the right edge of each head.
    var lsx = lx + nr - t, rsx = rx + nr - t;
    var lTop = cy - Math.floor(s * 0.26), rTop = cy - Math.floor(s * 0.34);
    ctx.fillRect(lsx, lTop, t, ly - lTop);
    ctx.fillRect(rsx, rTop, t, ry - rTop);
    // Slanted beam joining the stem tops.
    var bh = Math.floor(t * 2.2);
    ctx.fillPolygon([lsx, lTop, rsx + t, rTop, rsx + t, rTop + bh, lsx, lTop + bh]);
}
