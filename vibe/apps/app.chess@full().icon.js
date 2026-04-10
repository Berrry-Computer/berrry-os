module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    // 2x2 board outline
    var bs = Math.floor(s * 0.6);
    var bx = cx - Math.floor(bs / 2), by = cy - Math.floor(bs / 2);
    for (var i = 0; i < t; i++) ctx.strokeRect(bx + i, by + i, bs - i * 2, bs - i * 2);
    // Cross divider
    ctx.fillRect(bx, cy - Math.floor(t / 2), bs, t);
    ctx.fillRect(cx - Math.floor(t / 2), by, t, bs);
    // Fill two diagonal cells
    var half = Math.floor(bs / 2);
    ctx.fillRect(bx + t, by + t, half - t, half - t);
    ctx.fillRect(cx + Math.floor(t / 2), cy + Math.floor(t / 2), half - t, half - t);
    // King symbol on white cell
    ctx.setColor('#FFFFFF');
    ctx.setFont(Math.floor(s * 0.22));
    var m = ctx.measureText('K');
    ctx.fillText('K', cx + Math.floor((half - m.width) / 2), by + Math.floor((half - s * 0.22) / 2) + t);
}
