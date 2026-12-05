// Sun: ring disc plus eight rays. The disc is one ring polygon (a sampled
// drawCircle leaves pips at the compass points); rays are filled bars on whole
// pixels, the diagonals at an exact 45 degrees, all mirrored about the tile's
// pixel boundary.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 25));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var r = Math.round(S * 0.2);                       // disc outer radius
  var ro = r + Math.round(S * 0.05), rl = Math.round(S * 0.12);
  ctx.setColor(THEME.ink);

  var N = 96, pts = [], i, a;
  for (i = 0; i <= N; i++) { a = 2 * Math.PI * i / N; pts.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r); }
  for (i = N; i >= 0; i--) { a = 2 * Math.PI * i / N; pts.push(cx + Math.cos(a) * (r - t), cy + Math.sin(a) * (r - t)); }
  ctx.fillPolygon(pts);

  // Straight rays.
  var hT = Math.floor(t / 2);   // whole-pixel bars (odd t sits 1px right)
  ctx.fillRect(cx - hT, cy - ro - rl, t, rl);
  ctx.fillRect(cx - hT, cy + ro, t, rl);
  ctx.fillRect(cx - ro - rl, cy - hT, rl, t);
  ctx.fillRect(cx + ro, cy - hT, rl, t);
  // Diagonal rays: 45-degree bars of the same weight.
  var d0 = Math.round(ro / Math.SQRT2), d1 = Math.round((ro + rl) / Math.SQRT2);
  var q = t / 2 / Math.SQRT2;   // half-width, projected onto each axis
  for (var sx = -1; sx <= 1; sx += 2) {
    for (var sy = -1; sy <= 1; sy += 2) {
      // The bar runs along (sx, sy); its sides are offset along (-sy, sx).
      ctx.fillPolygon([
        cx + sx * d0 - sy * q, cy + sy * d0 + sx * q,
        cx + sx * d1 - sy * q, cy + sy * d1 + sx * q,
        cx + sx * d1 + sy * q, cy + sy * d1 - sx * q,
        cx + sx * d0 + sy * q, cy + sy * d0 - sx * q
      ]);
    }
  }
};
