module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 25));
    // Draw stacked card outlines
    ctx.setColor('#000000');
    // Back card
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(W*0.15 + i, H*0.1 + i, W*0.5 - i*2, H*0.7 - i*2);
    }
    // Middle card
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(W*0.25 + i, H*0.15 + i, W*0.5 - i*2, H*0.7 - i*2);
    }
    // Front card (filled white)
    ctx.setColor('#FFFFFF');
    ctx.fillRect(W*0.35, H*0.2, W*0.5, H*0.7);
    ctx.setColor('#000000');
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(W*0.35 + i, H*0.2 + i, W*0.5 - i*2, H*0.7 - i*2);
    }
    // Spade symbol on front card
    ctx.setFont(FONT.body);
    var tm = ctx.measureText('\u2660');
    ctx.fillText('\u2660', W*0.35 + (W*0.5 - tm.width)/2, H*0.2 + (H*0.7 - FONT.body)/2);
}
