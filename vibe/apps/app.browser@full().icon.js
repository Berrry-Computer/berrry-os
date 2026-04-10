// Browser icon — globe with lines
module.exports = function(ctx, env) {
    var cx = env.w / 2;
    var cy = env.h / 2;
    var s = Math.min(env.w, env.h);
    var t = Math.max(2, Math.floor(s / 25));
    var r = s * 0.35;

    ctx.setColor('#000000');

    // Globe circle
    for (var k = 0; k < t; k++) {
        ctx.drawCircle(cx, cy, r - k);
    }

    // Horizontal lines
    for (var k = 0; k < t; k++) {
        ctx.drawLine(cx - r, cy + k, cx + r, cy + k);
        ctx.drawLine(cx - r * 0.8, cy - r * 0.5 + k, cx + r * 0.8, cy - r * 0.5 + k);
        ctx.drawLine(cx - r * 0.8, cy + r * 0.5 + k, cx + r * 0.8, cy + r * 0.5 + k);
    }

    // Vertical ellipse (meridian)
    for (var k = 0; k < t; k++) {
        ctx.drawLine(cx + k, cy - r, cx + k, cy + r);
    }

    // Curved meridian approximation
    var steps = 8;
    for (var i = 0; i < steps; i++) {
        var t1 = -Math.PI / 2 + (Math.PI * i) / steps;
        var t2 = -Math.PI / 2 + (Math.PI * (i + 1)) / steps;
        var x1 = cx + Math.sin(t1) * r * 0.5;
        var y1 = cy + Math.cos(t1) * r * -1;
        var x2 = cx + Math.sin(t2) * r * 0.5;
        var y2 = cy + Math.cos(t2) * r * -1;
        for (var k = 0; k < t; k++) {
            ctx.drawLine(x1 + k, y1, x2 + k, y2);
        }
    }
    for (var i = 0; i < steps; i++) {
        var t1 = -Math.PI / 2 + (Math.PI * i) / steps;
        var t2 = -Math.PI / 2 + (Math.PI * (i + 1)) / steps;
        var x1 = cx - Math.sin(t1) * r * 0.5;
        var y1 = cy + Math.cos(t1) * r * -1;
        var x2 = cx - Math.sin(t2) * r * 0.5;
        var y2 = cy + Math.cos(t2) * r * -1;
        for (var k = 0; k < t; k++) {
            ctx.drawLine(x1 + k, y1, x2 + k, y2);
        }
    }
}
