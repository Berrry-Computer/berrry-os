module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Three small counter boxes
    var bw = Math.floor(s * 0.22), bh = Math.floor(s * 0.3);
    var gap = Math.floor(s * 0.06);
    var totalW = bw * 3 + gap * 2;
    var sx = cx - Math.floor(totalW / 2);
    var sy = cy - Math.floor(bh / 2);
    for (var b = 0; b < 3; b++) {
        var bx = sx + b * (bw + gap);
        for (var i = 0; i < t; i++) ctx.strokeRect(bx + i, sy + i, bw - i * 2, bh - i * 2);
        // Number inside
        ctx.setFont(Math.floor(s * 0.18));
        var n = '' + (b + 1);
        var m = ctx.measureText(n);
        ctx.fillText(n, bx + Math.floor((bw - m.width) / 2), sy + Math.floor((bh - s * 0.18) / 2));
    }
}
