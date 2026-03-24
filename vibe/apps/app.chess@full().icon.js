module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    // Draw 4x4 checkerboard chess pattern
    var cellW = W / 4;
    var cellH = H / 4;
    for (var r=0;r<4;r++) {
      for (var c=0;c<4;c++) {
        if ((r+c)%2===0) ctx.setColor('#FFFFFF');
        else ctx.setColor('#000000');
        ctx.fillRect(c*cellW, r*cellH, cellW, cellH);
      }
    }
    // King symbol in center
    ctx.setColor('#000000');
    ctx.setFont(FONT.title);
    var tm = ctx.measureText('K');
    ctx.fillText('K', (W-tm.width)/2, (H-FONT.title)/2);
}
