module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = W / 2, cy = H / 2;
  var S = Math.min(W, H);
  var t = Math.max(2, Math.floor(S / 25));

  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // Plate.
  ctx.drawCircle(cx, cy + S * 0.05, S * 0.23);
  ctx.drawCircle(cx, cy + S * 0.05, S * 0.13);

  // Compact fork silhouette. Draw a small head and cut slots out of it so
  // separate prongs do not read as a pitchfork at launcher size.
  var fx = cx - S * 0.34;
  var headW = Math.max(t * 3.6, S * 0.11);
  var headH = S * 0.13;
  var headX = fx - headW / 2;
  var headY = cy - S * 0.28;
  ctx.fillRect(headX, headY, headW, headH);
  ctx.setColor('#FFFFFF');
  var slotW = Math.max(1, Math.floor(t * 0.55));
  ctx.fillRect(fx - slotW / 2 - headW * 0.18, headY, slotW, headH * 0.72);
  ctx.fillRect(fx - slotW / 2 + headW * 0.18, headY, slotW, headH * 0.72);
  ctx.setColor('#000000');
  var tineBase = headY + headH;
  ctx.fillRect(fx - t * 0.55, tineBase, t * 1.1, S * 0.38);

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
