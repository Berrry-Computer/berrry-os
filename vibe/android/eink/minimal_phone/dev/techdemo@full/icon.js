module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h) * 0.4;
    var lw = Math.max(2, Math.floor(s / 10));
    ctx.setColor('#000000');
    // Beaker/flask shape
    // Neck (narrow top)
    ctx.fillRect(cx - s * 0.2, cy - s * 0.9, s * 0.4, s * 0.5);
    // Body (wide bottom) - trapezoid via polygon
    ctx.fillPolygon([
        cx - s * 0.2, cy - s * 0.4,
        cx + s * 0.2, cy - s * 0.4,
        cx + s * 0.55, cy + s * 0.8,
        cx - s * 0.55, cy + s * 0.8
    ]);
    // White interior
    ctx.setColor('#ffffff');
    ctx.fillPolygon([
        cx - s * 0.2 + lw, cy - s * 0.4,
        cx + s * 0.2 - lw, cy - s * 0.4,
        cx + s * 0.55 - lw, cy + s * 0.8 - lw,
        cx - s * 0.55 + lw, cy + s * 0.8 - lw
    ]);
    ctx.fillRect(cx - s * 0.2 + lw, cy - s * 0.9, s * 0.4 - lw * 2, s * 0.5);
    // Liquid fill at bottom
    ctx.setColor('#000000');
    ctx.fillPolygon([
        cx - s * 0.38, cy + s * 0.3,
        cx + s * 0.38, cy + s * 0.3,
        cx + s * 0.55 - lw, cy + s * 0.8 - lw,
        cx - s * 0.55 + lw, cy + s * 0.8 - lw
    ]);
    // Rim at top
    ctx.fillRect(cx - s * 0.35, cy - s * 0.9, s * 0.7, lw);
};
