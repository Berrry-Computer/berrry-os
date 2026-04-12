module.exports = function(ctx, env) {
  const w = env.w, h = env.h;
  ctx.setColor('#000000');
  ctx.setFont(Math.floor(h * 0.45));
  const m = ctx.measureText('Aa');
  ctx.fillText('Aa', (w - m.width) / 2, (h - m.height) / 2);
  ctx.setFont(Math.floor(h * 0.25));
  const m2 = ctx.measureText('\u2500\u2502');
  ctx.fillText('\u2500\u2502', (w - m2.width) / 2, h * 0.65);
}
