module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    // Center hub
    var ri = Math.floor(s * 0.11);
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, ri);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, Math.max(1, ri - t));
    ctx.setColor('#000000');
    // Gear teeth
    var teeth = 6;
    var inner = Math.floor(s * 0.20);
    var outer = Math.floor(s * 0.35);
    var tw = Math.max(3, Math.floor(s * 0.07));
    for (var i = 0; i < teeth; i++) {
        var a = i * Math.PI / 3;
        var cos = Math.cos(a), sin = Math.sin(a);
        var px = Math.floor(cos * inner), py = Math.floor(sin * inner);
        var qx = Math.floor(cos * outer), qy = Math.floor(sin * outer);
        var dx = Math.floor(-sin * tw), dy = Math.floor(cos * tw);
        // Draw each tooth edge with thickness
        for (var j = 0; j < t; j++) {
            var ox = Math.floor(-sin * j), oy = Math.floor(cos * j);
            ctx.drawLine(cx + px + dx + ox, cy + py + dy + oy, cx + qx + dx + ox, cy + qy + dy + oy);
            ctx.drawLine(cx + px - dx + ox, cy + py - dy + oy, cx + qx - dx + ox, cy + qy - dy + oy);
            ctx.drawLine(cx + qx + dx + ox, cy + qy + dy + oy, cx + qx - dx + ox, cy + qy - dy + oy);
            ctx.drawLine(cx + px + dx + ox, cy + py + dy + oy, cx + px - dx + ox, cy + py - dy + oy);
        }
    }
}
