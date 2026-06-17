module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var bw = Math.floor(w * 0.6), bh = Math.floor(h * 0.75);
    var bx = cx - Math.floor(bw / 2), by = cy - Math.floor(bh / 2);
    ctx.setLineWidth(t);
    ctx.strokeRect(bx, by, bw, bh);
    var dh = Math.floor(bh * 0.22);
    ctx.fillRect(bx + 4, by + 4, bw - 8, dh);
    var gy = by + dh + 6;
    var margin = 5;
    var gw = bw - margin * 2;
    var gh = bh - dh - 10;
    var cols = 3, rows = 4;
    var gap = 2;
    var btnW = Math.floor((gw - gap * (cols - 1)) / cols);
    var btnH = Math.floor((gh - gap * (rows - 1)) / rows);
    for (var r = 0; r < rows; r++)
      for (var c = 0; c < cols; c++)
        ctx.fillRect(bx + margin + c * (btnW + gap), gy + r * (btnH + gap), btnW, btnH);
}
