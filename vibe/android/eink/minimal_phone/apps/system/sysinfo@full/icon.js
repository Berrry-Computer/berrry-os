module.exports = function(ctx, env) {
    var w = env.w;
    var h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var pad = Math.floor(s * 0.14);
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var x = Math.floor((w - s) / 2) + pad;
    var y = Math.floor((h - s) / 2) + pad;
    var mw = s - pad * 2;
    var mh = Math.floor(s * 0.56);
    ctx.setLineWidth(t);
    ctx.strokeRect(x, y, mw, mh);
    var cx = Math.floor(w / 2);
    var standY = y + mh;
    var stemW = Math.max(8, Math.floor(s * 0.14));
    var stemH = Math.max(4, Math.floor(s * 0.07));
    var footW = Math.max(18, Math.floor(s * 0.28));
    ctx.fillRect(cx - Math.floor(stemW / 2), standY, stemW, stemH);
    ctx.fillRect(cx - Math.floor(footW / 2), standY + stemH, footW, t);
    ctx.setFont(Math.floor(s * 0.38));
    var m = ctx.measureText('i');
    ctx.fillText('i', cx - Math.floor(m.width / 2), y + Math.floor((mh - m.height) / 2));
}
