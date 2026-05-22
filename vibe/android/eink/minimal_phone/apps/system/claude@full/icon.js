module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var t = Math.max(2, Math.floor(s / 18));

    // Stylized asterisk: 8 spokes radiating out — Claude's mark
    var r = Math.floor(s * 0.36);
    var inner = Math.floor(r * 0.18);

    // Diagonals slightly shorter for star-like feel
    var dirs = [
        { dx: 0,  dy: -1, len: r },
        { dx: 0,  dy:  1, len: r },
        { dx: -1, dy:  0, len: r },
        { dx: 1,  dy:  0, len: r },
        { dx: -0.7, dy: -0.7, len: r * 0.85 },
        { dx:  0.7, dy: -0.7, len: r * 0.85 },
        { dx: -0.7, dy:  0.7, len: r * 0.85 },
        { dx:  0.7, dy:  0.7, len: r * 0.85 }
    ];

    ctx.setLineWidth(t);
    for (var i = 0; i < dirs.length; i++) {
        var d = dirs[i];
        var x0 = cx + Math.floor(d.dx * inner);
        var y0 = cy + Math.floor(d.dy * inner);
        var x1 = cx + Math.floor(d.dx * d.len);
        var y1 = cy + Math.floor(d.dy * d.len);
        ctx.drawLine(x0, y0, x1, y1);
    }

    // Filled center dot
    ctx.fillCircle(cx, cy, Math.floor(inner * 1.2));
    ctx.setLineWidth(1);
}
