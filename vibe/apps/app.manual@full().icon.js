module.exports = function(ctx, env) {
    var w = env.w;
    var h = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    // Book shape
    ctx.strokeRect(6, 4, w - 12, h - 8);
    // Spine
    ctx.fillRect(6, 4, 3, h - 8);
    // Text lines
    for (var i = 0; i < 4; i++) {
      ctx.fillRect(14, 12 + i * 8, w - 24, 2);
    }
}
