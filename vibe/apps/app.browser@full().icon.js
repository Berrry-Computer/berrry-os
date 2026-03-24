// Browser icon — globe with lines
module.exports = function(ctx, env) {
    const cx = env.w / 2;
    const cy = env.h / 2;
    const r = Math.min(env.w, env.h) * 0.35;

    ctx.setColor('#000000');

    // Globe circle
    ctx.drawCircle(cx, cy, r);

    // Horizontal lines
    ctx.drawLine(cx - r, cy, cx + r, cy);
    ctx.drawLine(cx - r * 0.8, cy - r * 0.5, cx + r * 0.8, cy - r * 0.5);
    ctx.drawLine(cx - r * 0.8, cy + r * 0.5, cx + r * 0.8, cy + r * 0.5);

    // Vertical ellipse (meridian)
    ctx.drawLine(cx, cy - r, cx, cy + r);

    // Curved meridian approximation
    const steps = 8;
    for (let i = 0; i < steps; i++) {
        const t1 = -Math.PI / 2 + (Math.PI * i) / steps;
        const t2 = -Math.PI / 2 + (Math.PI * (i + 1)) / steps;
        const x1 = cx + Math.sin(t1) * r * 0.5;
        const y1 = cy + Math.cos(t1) * r * -1;
        const x2 = cx + Math.sin(t2) * r * 0.5;
        const y2 = cy + Math.cos(t2) * r * -1;
        ctx.drawLine(x1, y1, x2, y2);
    }
    for (let i = 0; i < steps; i++) {
        const t1 = -Math.PI / 2 + (Math.PI * i) / steps;
        const t2 = -Math.PI / 2 + (Math.PI * (i + 1)) / steps;
        const x1 = cx - Math.sin(t1) * r * 0.5;
        const y1 = cy + Math.cos(t1) * r * -1;
        const x2 = cx - Math.sin(t2) * r * 0.5;
        const y2 = cy + Math.cos(t2) * r * -1;
        ctx.drawLine(x1, y1, x2, y2);
    }
}
