module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var pad = Math.floor(s * 0.14);
    var x = Math.floor((w - s) / 2) + pad;
    var y = Math.floor((h - s) / 2) + pad;
    var ww = s - pad * 2;
    var wh = s - pad * 2;
    var barH = Math.max(8, Math.floor(s * 0.12));
    var font = Math.max(18, Math.floor(s * 0.28));

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    ctx.strokeRect(x, y, ww, wh);
    ctx.fillRect(x, y, ww, barH);
    ctx.setFont(font, 'mono');
    ctx.fillText('>_', x + Math.floor(s * 0.12), y + barH + Math.floor(s * 0.14));
}
