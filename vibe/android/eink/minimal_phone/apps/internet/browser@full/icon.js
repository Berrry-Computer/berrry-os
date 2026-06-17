// Browser icon — globe with lines
module.exports = function(ctx, env) {
    var cx = env.w / 2;
    var cy = env.h / 2;
    var s = Math.min(env.w, env.h);
    var t = Math.max(2, Math.floor(s / 25));
    var r = s * 0.35;

    ctx.setColor('#000000');
    ctx.setLineWidth(t);

    // Globe circle
    ctx.drawCircle(cx, cy, r);

    // Horizontal lines
    ctx.drawLine(cx - r, cy, cx + r, cy);
    ctx.drawLine(cx - r * 0.8, cy - r * 0.5, cx + r * 0.8, cy - r * 0.5);
    ctx.drawLine(cx - r * 0.8, cy + r * 0.5, cx + r * 0.8, cy + r * 0.5);

    // Vertical ellipse (meridian)
    ctx.drawLine(cx, cy - r, cx, cy + r);

    // Curved meridian approximation
    var steps = 8;
    for (var i = 0; i < steps; i++) {
        var t1 = -Math.PI / 2 + (Math.PI * i) / steps;
        var t2 = -Math.PI / 2 + (Math.PI * (i + 1)) / steps;
        var x1 = cx + Math.sin(t1) * r * 0.5;
        var y1 = cy + Math.cos(t1) * r * -1;
        var x2 = cx + Math.sin(t2) * r * 0.5;
        var y2 = cy + Math.cos(t2) * r * -1;
        ctx.drawLine(x1, y1, x2, y2);
    }
    for (var i = 0; i < steps; i++) {
        var t1 = -Math.PI / 2 + (Math.PI * i) / steps;
        var t2 = -Math.PI / 2 + (Math.PI * (i + 1)) / steps;
        var x1 = cx - Math.sin(t1) * r * 0.5;
        var y1 = cy + Math.cos(t1) * r * -1;
        var x2 = cx - Math.sin(t2) * r * 0.5;
        var y2 = cy + Math.cos(t2) * r * -1;
        ctx.drawLine(x1, y1, x2, y2);
    }
}
