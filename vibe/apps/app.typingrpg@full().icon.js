module.exports = function(ctx, env) {
    ctx.clear('#FFFFFF');
    var cx = env.w / 2;
    var cy = env.h / 2;
    ctx.setFont(18);
    ctx.setColor('#000000');
    var m = ctx.measureText('TYPE');
    ctx.fillText('TYPE', cx - m.width / 2, cy - 6);
    // Sword underline
    ctx.fillRect(cx - m.width / 2 - 4, cy + 4, m.width + 8, 3);
    ctx.fillRect(cx + m.width / 2 + 2, cy - 6, 3, 16);
    ctx.fillRect(cx + m.width / 2 - 4, cy + 1, 14, 3);
}
