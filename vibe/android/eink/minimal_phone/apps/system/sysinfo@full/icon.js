module.exports = function(ctx, env) {
    var w = env.w;
    var h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var pad = 6;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var mw = w - pad * 2;
    var mh = h - pad * 2 - 10;
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(pad + i, pad + i, mw - i * 2, mh - i * 2);
    }
    var cx = Math.floor(w / 2);
    ctx.fillRect(cx - 6, pad + mh, 12, 4);
    ctx.fillRect(cx - 10, pad + mh + 4, 20, 3);
    ctx.setFont(FONT.title);
    var m = ctx.measureText('i');
    ctx.fillText('i', cx - Math.floor(m.width / 2), Math.floor(pad + mh / 2) - Math.floor(m.height / 2));
}
