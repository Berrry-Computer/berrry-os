// Solid handset: a gently curved grip with round ear and mouth pads.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  // The grip is a band around a far-off centre up and to the right, so it
  // bows toward the bottom-left like a handset held to the cheek.
  var ox = w / 2 + s * 0.375, oy = h / 2 - s * 0.375, R = s * 0.7;
  var a0 = Math.PI * 0.53, a1 = Math.PI * 0.97, n = 14;
  function ring(a, r) { return [ox + Math.cos(a) * r, oy + Math.sin(a) * r]; }
  ctx.setColor(THEME.ink);
  var band = [], i, p;
  var b0 = a0 + 0.1, b1 = a1 - 0.1;
  for (i = 0; i <= n; i++) { p = ring(b0 + (b1 - b0) * i / n, R + s * 0.06); band.push(p[0], p[1]); }
  for (i = n; i >= 0; i--) { p = ring(b0 + (b1 - b0) * i / n, R - s * 0.06); band.push(p[0], p[1]); }
  ctx.fillPolygon(band);
  // Pads: round blobs at each end, set in toward the cheek.
  var pr = s * 0.12;
  p = ring(a0 + 0.1, R - s * 0.08); ctx.fillCircle(p[0], p[1], pr);
  p = ring(a1 - 0.1, R - s * 0.08); ctx.fillCircle(p[0], p[1], pr);
};
