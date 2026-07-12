module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = W / 2, cy = H / 2;
  var S = Math.min(W, H);
  var t = Math.max(2, Math.floor(S / 26));
  var plateW = S * 0.56;
  var plateH = S * 0.34;
  var px = cx - plateW / 2;
  var py = cy - plateH / 2 + S * 0.04;

  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.drawCircle(cx, cy + S * 0.05, plateW * 0.34);
  ctx.drawCircle(cx, cy + S * 0.05, plateW * 0.21);

  // Fork.
  var fx = px - S * 0.12;
  ctx.drawLine(fx, py - S * 0.08, fx, py + plateH * 0.8);
  ctx.drawLine(fx - S * 0.04, py - S * 0.08, fx - S * 0.04, py + S * 0.08);
  ctx.drawLine(fx, py - S * 0.08, fx, py + S * 0.08);
  ctx.drawLine(fx + S * 0.04, py - S * 0.08, fx + S * 0.04, py + S * 0.08);

  // Knife.
  var kx = px + plateW + S * 0.12;
  ctx.drawLine(kx, py - S * 0.08, kx, py + plateH * 0.8);
  ctx.fillRect(kx - t, py - S * 0.08, t * 2, S * 0.18);
};
