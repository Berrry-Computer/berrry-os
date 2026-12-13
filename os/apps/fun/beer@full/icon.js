module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  ctx.setColor('#000000');
  ctx.setLineWidth(Math.max(2, w * 0.05));
  ctx.strokeRect(w * 0.2, h * 0.16, w * 0.6, h * 0.7);
  ctx.fillRect(w * 0.27, h * 0.38, w * 0.46, h * 0.4);
  ctx.setLineWidth(1);
  ctx.fillCircle(w * 0.32, h * 0.32, w * 0.09);
  ctx.fillCircle(w * 0.49, h * 0.29, w * 0.1);
  ctx.fillCircle(w * 0.67, h * 0.32, w * 0.09);
};
