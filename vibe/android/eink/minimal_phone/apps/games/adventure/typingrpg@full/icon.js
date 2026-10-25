// A sword driven into a keyboard key, sword-in-the-stone style: fight by typing.
module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    // Keycap: a solid skirt with a lighter, inset top face.
    var kw = Math.floor(s * 0.66), kh = Math.floor(s * 0.3);
    var kx = cx - Math.floor(kw / 2), ky = cy + Math.floor(s * 0.1);
    ctx.fillRect(kx, ky, kw, kh);
    ctx.setColor('#ffffff');
    var fi = Math.floor(kw * 0.12);
    ctx.fillRect(kx + fi, ky + t, kw - fi * 2, kh - t * 3);
    ctx.setColor('#000000');
    // Blade: pointed tip up top, buried in the key face.
    var bw = Math.max(t, Math.floor(s * 0.055)) * 2;   // even: the tip's sides step 2:1
    var tip = cy - Math.floor(s * 0.44), guard = cy - Math.floor(s * 0.12);
    ctx.fillPolygon([cx, tip, cx + bw / 2, tip + bw, cx + bw / 2, guard, cx - bw / 2, guard, cx - bw / 2, tip + bw]);
    // Crossguard and grip down into the key.
    var gw = Math.floor(s * 0.38);
    ctx.fillRect(cx - Math.floor(gw / 2), guard, gw, t * 2);
    ctx.fillRect(cx - t, guard + t * 2, t * 2, ky + t - guard - t * 2);
    // Slot in the key face around the grip.
    ctx.fillRect(cx - t * 2, ky + t, t * 4, Math.max(1, Math.floor(t / 2)));
}
