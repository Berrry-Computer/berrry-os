module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  ctx.setColor('#000000');
  ctx.setLineWidth(4);
  ctx.strokeRect(8, 10, W - 16, H - 20);
  ctx.fillRect(8, 24, W - 16, 12);
  ctx.setColor('#ffffff');
  ctx.fillCircle(26, 30, 4);
  ctx.fillCircle(W - 26, 30, 4);
  ctx.setColor('#000000');
  ctx.setLineWidth(3);
  var y = 50;
  for (var i = 0; i < 3; i++) {
    ctx.fillRect(24, y + i * 18, 8, 8);
    ctx.drawLine(42, y + 4 + i * 18, W - 24, y + 4 + i * 18);
  }
};
