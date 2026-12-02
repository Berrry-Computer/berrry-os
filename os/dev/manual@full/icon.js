// A closed book with a spine band and a question mark: the manual.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var bw = Math.floor(s * 0.58), bh = Math.floor(s * 0.74);
  var x = Math.floor((w - bw) / 2), y = Math.floor((h - bh) / 2);
  var sp = Math.floor(bw * 0.2);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, bw, bh);
  ctx.fillRect(x, y, sp, bh);
  // Page edge along the bottom.
  ctx.fillRect(x + sp, y + bh - t * 3, bw - sp, t);
  var fs = Math.floor(bh * 0.5);
  ctx.setFont(fs);
  var m = ctx.measureText('?');
  var qx = x + sp + Math.floor((bw - sp - m.width) / 2), qy = y + Math.floor((bh - fs) / 2) - t;
  ctx.fillText('?', qx, qy);
  ctx.setLineWidth(1);
};
