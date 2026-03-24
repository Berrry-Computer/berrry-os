module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var bw = Math.floor(w * 0.75), bh = Math.floor(h * 0.5);
    var bx = cx - Math.floor(bw / 2), by = cy - Math.floor(bh / 2);
    ctx.strokeRect(bx, by, bw, bh);
    ctx.strokeRect(bx + 1, by + 1, bw - 2, bh - 2);
    var m = 4, gap = 2;
    var kw = Math.floor((bw - m * 2 - gap * 6) / 7);
    var kh = Math.floor((bh - m * 2 - gap * 2) / 3);
    for (var c = 0; c < 7; c++)
      ctx.strokeRect(bx + m + c * (kw + gap), by + m, kw, kh);
    var off2 = Math.floor(kw / 2);
    for (var c = 0; c < 6; c++)
      ctx.strokeRect(bx + m + off2 + c * (kw + gap), by + m + kh + gap, kw, kh);
    var spW = Math.floor(bw * 0.5);
    ctx.strokeRect(cx - Math.floor(spW / 2), by + m + (kh + gap) * 2, spW, kh);
}
