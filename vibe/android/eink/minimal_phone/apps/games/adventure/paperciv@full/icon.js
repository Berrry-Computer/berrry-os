module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Castle tower outline
    var tw = Math.floor(s * 0.5), th = Math.floor(s * 0.45);
    var tx = cx - Math.floor(tw / 2), ty = cy - Math.floor(th / 2) + Math.floor(s * 0.08);
    for (var i = 0; i < t; i++) ctx.strokeRect(tx + i, ty + i, tw - i * 2, th - i * 2);
    // Battlements
    var mw = Math.floor(tw / 5);
    for (var b = 0; b < 3; b++) {
        var bx = tx + b * mw * 2;
        for (var i = 0; i < t; i++) ctx.strokeRect(bx + i, ty - mw + i, mw - i * 2, mw - i * 2);
    }
    // Door arch
    var dw = Math.floor(tw * 0.25), dh = Math.floor(th * 0.4);
    var dx = cx - Math.floor(dw / 2), dy = ty + th - dh;
    for (var i = 0; i < t; i++) ctx.strokeRect(dx + i, dy + i, dw - i * 2, dh - i);
    // Sword above
    ctx.fillRect(cx - Math.floor(t / 2), cy - Math.floor(s * 0.4), t, Math.floor(s * 0.2));
    var crossW = Math.floor(s * 0.14);
    ctx.fillRect(cx - Math.floor(crossW / 2), cy - Math.floor(s * 0.24), crossW, t);
}
