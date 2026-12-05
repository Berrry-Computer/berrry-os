// Alarm clock: face, bell knob on top, clapper below, hands at 12 and 2.
// The 2 o'clock hand is an exact 2:1 slope on whole pixels.
module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 2;
    var r = Math.floor(s * 0.30);
    // Circles are centred on pixel (cx, cy); centre the strokes there too.
    var e = (t & 1) ? 0 : 0.5;
    ctx.setColor(THEME.ink);
    ctx.setLineWidth(t);
    // Clock circle
    ctx.drawCircle(cx, cy, r);
    // Bell top
    ctx.drawCircle(cx, cy - r - Math.floor(s * 0.06), Math.floor(s * 0.06));
    // Clapper
    ctx.fillCircle(cx, cy + r + Math.floor(t * 1.5), t + 1);
    // Alarm hands (pointing to 12 and 2)
    var k = Math.round(r * 0.43 / Math.sqrt(5));
    ctx.drawLine(cx + e, cy + e, cx + e, cy - Math.floor(r * 0.5) + e);
    ctx.drawLine(cx + e, cy + e, cx + 2 * k + e, cy - k + e);
    ctx.setLineWidth(1);
    ctx.fillCircle(cx, cy, t + 1);
}
