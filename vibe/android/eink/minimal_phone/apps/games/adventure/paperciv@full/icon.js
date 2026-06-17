module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    // Castle tower outline
    var tw = Math.floor(s * 0.5), th = Math.floor(s * 0.45);
    var tx = cx - Math.floor(tw / 2), ty = cy - Math.floor(th / 2) + Math.floor(s * 0.08);
    ctx.strokeRect(tx, ty, tw, th);
    // Battlements
    var mw = Math.floor(tw / 5);
    for (var b = 0; b < 3; b++) {
        var bx = tx + b * mw * 2;
        ctx.strokeRect(bx, ty - mw, mw, mw);
    }
    // Door arch
    var dw = Math.floor(tw * 0.25), dh = Math.floor(th * 0.4);
    var dx = cx - Math.floor(dw / 2), dy = ty + th - dh;
    ctx.strokeRect(dx, dy, dw, dh);
    // Sword above
    ctx.fillRect(cx - Math.floor(t / 2), cy - Math.floor(s * 0.4), t, Math.floor(s * 0.2));
    var crossW = Math.floor(s * 0.14);
    ctx.fillRect(cx - Math.floor(crossW / 2), cy - Math.floor(s * 0.24), crossW, t);
}
