module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = W / 2, cy = H / 2;
  var S = Math.min(W, H);
  var t = Math.max(2, Math.floor(S / 25));

  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);

  // Plate.
  ctx.drawCircle(cx, cy + S * 0.05, S * 0.23);
  ctx.drawCircle(cx, cy + S * 0.05, S * 0.13);

  // Fork: three tines of stroke weight with whole-pixel slots, on a short
  // solid neck and a stroke-weight handle (the old slots were 1px cuts out of a
  // fractional block, which left 1px tines at launcher size).
  var gap = Math.max(1, Math.floor(t / 2));
  var headW = 3 * t + 2 * gap;
  var fxc = Math.round(cx - S * 0.34);                 // fork centre column
  var headX = fxc - Math.floor(headW / 2);
  var headY = Math.round(cy - S * 0.28);
  var tineH = Math.round(S * 0.1), neckH = Math.max(t, Math.round(S * 0.04));
  for (var k = 0; k < 3; k++) ctx.fillRect(headX + k * (t + gap), headY, t, tineH);
  ctx.fillRect(headX, headY + tineH, headW, neckH);
  var hx = headX + Math.floor((headW - t) / 2);
  ctx.fillRect(hx, headY + tineH + neckH, t, Math.round(cy + S * 0.29) - (headY + tineH + neckH));

  // Knife silhouette: one long table-knife shape with a narrow handle.
  var kx = cx + S * 0.34;
  ctx.fillPolygon([
    kx - t * 0.55, cy + S * 0.29,
    kx + t * 0.65, cy + S * 0.29,
    kx + t * 0.65, cy - S * 0.09,
    kx + S * 0.055, cy - S * 0.22,
    kx + S * 0.025, cy - S * 0.31,
    kx - t * 0.55, cy - S * 0.19
  ]);
};
