// Map icon — folded map with pin marker
module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = W / 2, cy = H / 2;
  var s = Math.min(W, H) * 0.35;

  ctx.setColor('#000000');

  // Map outline (folded paper shape)
  var mx = cx - s, my = cy - s * 0.8;
  var mw = s * 2, mh = s * 1.6;
  ctx.strokeRect(mx, my, mw, mh);

  // Fold lines
  var third = mw / 3;
  ctx.drawLine(mx + third, my, mx + third, my + mh);
  ctx.drawLine(mx + third * 2, my, mx + third * 2, my + mh);

  // Road lines on map
  ctx.drawLine(mx + 4, cy, mx + mw - 4, cy);
  ctx.drawLine(cx, my + 4, cx, my + mh - 4);

  // Pin marker (circle + point)
  var px = cx + s * 0.3, py = cy - s * 0.3;
  ctx.fillCircle(px, py, s * 0.25);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(px, py, s * 0.12);
}
