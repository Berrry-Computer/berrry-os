// Map icon — folded map with pin marker
module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = Math.floor(W / 2), cy = Math.floor(H / 2);
  var S = Math.min(W, H);
  var t = Math.max(2, Math.floor(S / 25));
  var s = Math.round(S * 0.35);   // whole pixels throughout

  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // Map outline
  var mh = Math.round(s * 0.8) * 2;
  var mx = cx - s, my = cy - mh / 2;
  var mw = s * 2;
  ctx.strokeRect(mx, my, mw, mh);

  // Fold lines: filled bars inside the frame (a drawLine to my + mh poked a
  // pixel out below it), mirrored about the map's centre.
  var third = Math.round(mw / 3), h1 = Math.floor(t / 2);
  ctx.fillRect(mx + third - h1, my, t, mh);
  ctx.fillRect(mx + mw - third + h1 - t, my, t, mh);

  // Road lines
  ctx.fillRect(mx + 4, cy, mw - 8, t);
  ctx.fillRect(cx, my + 4, t, mh - 8);

  // Pin marker
  var px = cx + Math.round(s * 0.3), py = cy - Math.round(s * 0.3);
  ctx.fillCircle(px, py, Math.round(s * 0.25));
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(px, py, Math.round(s * 0.12));
}
