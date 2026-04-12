module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Monitor outline
    var mw = Math.floor(s * 0.55), mh = Math.floor(s * 0.4);
    var mx = cx - Math.floor(mw / 2), my = cy - Math.floor(mh / 2) - Math.floor(s * 0.05);
    for (var i = 0; i < t; i++) ctx.strokeRect(mx + i, my + i, mw - i * 2, mh - i * 2);
    // GL triangle inside
    var triH = Math.floor(mh * 0.5);
    var triW = Math.floor(mw * 0.4);
    var triCx = cx, triBot = my + mh - Math.floor(mh * 0.2);
    for (var i = 0; i < t; i++) {
        ctx.drawLine(triCx, triBot - triH + i, triCx - Math.floor(triW / 2) + i, triBot);
        ctx.drawLine(triCx - Math.floor(triW / 2), triBot - i, triCx + Math.floor(triW / 2), triBot - i);
        ctx.drawLine(triCx + Math.floor(triW / 2) - i, triBot, triCx, triBot - triH + i);
    }
    // Stand
    ctx.fillRect(cx - Math.floor(s * 0.04), my + mh, Math.floor(s * 0.08), Math.floor(s * 0.08));
    ctx.fillRect(cx - Math.floor(s * 0.1), my + mh + Math.floor(s * 0.08), Math.floor(s * 0.2), t);
}
