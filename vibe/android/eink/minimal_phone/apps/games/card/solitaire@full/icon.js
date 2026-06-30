module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 25));
    // Draw stacked card outlines
    ctx.setLineWidth(t);
    // Back card (filled white)
    ctx.setColor('#FFFFFF');
    ctx.fillRect(W*0.15, H*0.1, W*0.5, H*0.7);
    ctx.setColor('#000000');
    ctx.strokeRect(W*0.15, H*0.1, W*0.5, H*0.7);
    // Middle card (filled white)
    ctx.setColor('#FFFFFF');
    ctx.fillRect(W*0.25, H*0.15, W*0.5, H*0.7);
    ctx.setColor('#000000');
    ctx.strokeRect(W*0.25, H*0.15, W*0.5, H*0.7);
    // Front card (filled white)
    ctx.setColor('#FFFFFF');
    ctx.fillRect(W*0.35, H*0.2, W*0.5, H*0.7);
    ctx.setColor('#000000');
    ctx.strokeRect(W*0.35, H*0.2, W*0.5, H*0.7);
    // Spade symbol on front card
    var sf = Math.floor(s * 0.28);
    ctx.setFont(sf);
    var tm = ctx.measureText('\u2660');
    ctx.fillText('\u2660', W*0.35 + (W*0.5 - tm.width)/2, H*0.2 + (H*0.7 - tm.height)/2);
}
