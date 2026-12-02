module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Monitor outline
    var mw = Math.floor(s * 0.55), mh = Math.floor(s * 0.4);
    var mx = cx - Math.floor(mw / 2), my = cy - Math.floor(mh / 2) - Math.floor(s * 0.05);
    ctx.setLineWidth(t);
    ctx.strokeRect(mx, my, mw, mh);
    // GL triangle inside
    var triH = Math.floor(mh * 0.5);
    var triW = Math.floor(mw * 0.4);
    var triCx = cx, triBot = my + mh - Math.floor(mh * 0.2);
    ctx.drawLine(triCx, triBot - triH, triCx - Math.floor(triW / 2), triBot);
    ctx.drawLine(triCx - Math.floor(triW / 2), triBot, triCx + Math.floor(triW / 2), triBot);
    ctx.drawLine(triCx + Math.floor(triW / 2), triBot, triCx, triBot - triH);
    // Stand
    ctx.fillRect(cx - Math.floor(s * 0.04), my + mh, Math.floor(s * 0.08), Math.floor(s * 0.08));
    ctx.fillRect(cx - Math.floor(s * 0.1), my + mh + Math.floor(s * 0.08), Math.floor(s * 0.2), t);
}
