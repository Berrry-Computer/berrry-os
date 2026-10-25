// A broadsword standing on a keycap: fight by typing.
module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Keycap at the bottom.
    var kw = Math.floor(s * 0.62), kh = Math.floor(s * 0.2);
    var ky = cy + Math.floor(s * 0.16);
    ctx.setLineWidth(t);
    ctx.strokeRect(cx - Math.floor(kw / 2), ky, kw, kh);
    ctx.fillRect(cx - Math.floor(kw / 2), ky + kh - t, kw, t * 2);
    // Blade: wide, with a pointed tip.
    var bw = Math.max(t * 2, Math.floor(s * 0.12));
    var top = cy - Math.floor(s * 0.42), base = cy - Math.floor(s * 0.02);
    ctx.fillPolygon([cx, top, cx + bw / 2, top + bw, cx + bw / 2, base, cx - bw / 2, base, cx - bw / 2, top + bw]);
    ctx.setColor('#ffffff');
    ctx.fillRect(cx - Math.floor(t / 4), top + bw, Math.max(1, Math.floor(t / 2)), base - top - bw - t);
    ctx.setColor('#000000');
    // Crossguard and grip resting on the key.
    var gw = Math.floor(s * 0.4);
    ctx.fillRect(cx - Math.floor(gw / 2), base, gw, t * 2);
    ctx.fillRect(cx - t, base + t * 2, t * 2, ky - base - t * 2);
    ctx.setLineWidth(1);
}
