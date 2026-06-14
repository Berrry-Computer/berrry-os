module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 22));
  ctx.setColor('#000000');
  var bw = S * 0.66, bh = S * 0.46;
  var bx = cx - bw / 2, by = cy - bh / 2 + S * 0.04;
  // Viewfinder bump
  ctx.fillRect(cx - S * 0.12, by - S * 0.10, S * 0.24, S * 0.10);
  // Body outline — thick
  ctx.setLineWidth(t);
  ctx.strokeRect(bx, by, bw, bh);
  // Lens — thick ring + solid pupil
  var lcy = by + bh / 2, lr = S * 0.15;
  ctx.drawCircle(cx, lcy, lr);
  ctx.setLineWidth(1);
  ctx.fillCircle(cx, lcy, lr * 0.42);
};
