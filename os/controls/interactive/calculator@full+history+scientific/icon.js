// Calculator: body, a display with a digit bar, square keys and a wide "=".
module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var bw = Math.floor(s * 0.58), bh = Math.floor(s * 0.78);
    var bx = cx - Math.floor(bw / 2), by = cy - Math.floor(bh / 2);
    var pad = Math.floor(bw * 0.14);
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    ctx.strokeRect(bx, by, bw, bh);
    // Display: filled, with a white digit bar at the right.
    var dh = Math.floor(bh * 0.2), dy = by + pad;
    ctx.fillRect(bx + pad, dy, bw - pad * 2, dh);
    ctx.setColor('#ffffff');
    ctx.fillRect(bx + bw - pad * 2 - Math.floor(bw * 0.3), dy + Math.floor(dh / 2) - Math.floor(t / 2), Math.floor(bw * 0.3), t);
    ctx.setColor('#000000');
    // 3x2 square keys, then a full-width "=" key.
    var gx = bx + pad, gw = bw - pad * 2, ky = dy + dh + Math.floor(pad * 0.9);
    var kr = Math.max(2, Math.floor(gw / 9)), step = Math.floor(gw / 3);
    for (var r = 0; r < 2; r++)
      for (var c = 0; c < 3; c++)
        ctx.fillRect(gx + step * c + Math.floor(step / 2) - kr, ky + r * (kr * 2 + Math.floor(pad * 0.6)), kr * 2, kr * 2);
    var ey = ky + 2 * (kr * 2 + Math.floor(pad * 0.6)), eh = by + bh - pad - ey;
    ctx.fillRect(gx, ey, gw, eh);
    ctx.setColor('#ffffff');
    var ew = Math.floor(gw * 0.3), em = ey + Math.floor(eh / 2);
    ctx.fillRect(cx - Math.floor(ew / 2), em - t - 1, ew, Math.max(1, Math.floor(t * 0.7)));
    ctx.fillRect(cx - Math.floor(ew / 2), em + 1, ew, Math.max(1, Math.floor(t * 0.7)));
    ctx.setColor('#000000');
}
