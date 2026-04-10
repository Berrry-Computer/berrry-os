// Map icon — folded map with pin marker
module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = W / 2, cy = H / 2;
  var S = Math.min(W, H);
  var t = Math.max(2, Math.floor(S / 25));
  var s = S * 0.35;

  ctx.setColor('#000000');

  // Map outline
  var mx = cx - s, my = cy - s * 0.8;
  var mw = s * 2, mh = s * 1.6;
  for (var i = 0; i < t; i++) ctx.strokeRect(mx + i, my + i, mw - i * 2, mh - i * 2);

  // Fold lines
  var third = mw / 3;
  for (var i = 0; i < t; i++) {
    ctx.drawLine(mx + third + i, my, mx + third + i, my + mh);
    ctx.drawLine(mx + third * 2 + i, my, mx + third * 2 + i, my + mh);
  }

  // Road lines
  ctx.fillRect(mx + 4, cy, mw - 8, t);
  ctx.fillRect(cx, my + 4, t, mh - 8);

  // Pin marker
  var px = cx + s * 0.3, py = cy - s * 0.3;
  ctx.fillCircle(px, py, s * 0.25);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(px, py, s * 0.12);
}
