// Speech bubble with a question mark.
module.exports = function (ctx, env) {
  var W = env.w, H = env.h, s = Math.min(W, H);
  var t = Math.max(2, Math.floor(s / 25));
  var x = (W - s) / 2 + s * 0.14, y = (H - s) / 2 + s * 0.14, w = s * 0.72, h = s * 0.56;
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, w, h);
  // little tail
  ctx.fillPolygon([x + w * 0.25, y + h, x + w * 0.45, y + h, x + w * 0.28, y + h + s * 0.12]);
  ctx.setFont(s * 0.42);
  var m = ctx.measureText('?');
  ctx.fillText('?', x + (w - m.width) / 2, y + (h - m.height) / 2);
};
