module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2);
    var cy = Math.floor(h / 2);
    var bw = Math.floor(w * 0.3);
    var bh = Math.floor(h * 0.4);
    var spine = 2;
    for (var i = 0; i < t; i++) {
      ctx.strokeRect(cx - bw - spine + i, cy - bh + i, bw - i * 2, bh * 2 - i * 2);
      ctx.strokeRect(cx + spine + i, cy - bh + i, bw - i * 2, bh * 2 - i * 2);
    }
    ctx.fillRect(cx - spine, cy - bh, spine * 2, bh * 2);
    var lx = cx - bw - spine + 4;
    var ly = cy - bh + 6;
    for (var i = 0; i < 4; i++) {
      ctx.fillRect(lx, ly + i * 8, bw - 8, 2);
    }
    var rx = cx + spine + 4;
    for (var i = 0; i < 4; i++) {
      ctx.fillRect(rx, ly + i * 8, bw - 8, 2);
    }
}
