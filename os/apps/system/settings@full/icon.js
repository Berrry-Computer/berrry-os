// Gear: eight solid square-ended teeth on a stroke-weight rim, plus a
// stroke-weight hub ring. Every part is one filled polygon (a sampled
// drawCircle / chain of drawLine segments left a ragged 1px outline), centred
// on the tile's pixel boundary so the teeth mirror exactly.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var rOuter = Math.round(s * 0.36);   // tooth tip
  var rRim = Math.round(s * 0.28);     // outer edge of the rim
  var rHole = Math.round(s * 0.12);    // outer edge of the hub ring
  var tw = Math.round(s * 0.11);       // tooth width (straight sides)

  ctx.setColor(THEME.ink);

  function ring(ro, ri) {
    var N = 96, pts = [], i, a;
    for (i = 0; i <= N; i++) { a = 2 * Math.PI * i / N; pts.push(cx + Math.cos(a) * ro, cy + Math.sin(a) * ro); }
    for (i = N; i >= 0; i--) { a = 2 * Math.PI * i / N; pts.push(cx + Math.cos(a) * ri, cy + Math.sin(a) * ri); }
    ctx.fillPolygon(pts);
  }

  ring(rRim, rRim - t);
  ring(rHole, rHole - t);

  // Teeth: rectangles from just inside the rim out to the tip.
  var r0 = rRim - t, hw = tw / 2;
  for (var k = 0; k < 8; k++) {
    var a = k * Math.PI / 4, c = Math.cos(a), sn = Math.sin(a);
    // Snap the axis-aligned ones exactly (cos/sin round-off would smear an edge).
    if (Math.abs(c) < 1e-9) c = 0; if (Math.abs(sn) < 1e-9) sn = 0;
    ctx.fillPolygon([
      cx + c * r0 - sn * hw, cy + sn * r0 + c * hw,
      cx + c * rOuter - sn * hw, cy + sn * rOuter + c * hw,
      cx + c * rOuter + sn * hw, cy + sn * rOuter - c * hw,
      cx + c * r0 + sn * hw, cy + sn * r0 - c * hw
    ]);
  }
};
