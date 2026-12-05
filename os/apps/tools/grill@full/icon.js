// Grill app icon: a front-view BBQ grate on legs with heat/smoke rising —
// the universal "grilling" glyph. All strokes black on white for e-ink.
// Legs splay at a clean 1:2 and the heat squiggles zigzag at 45 degrees on whole
// pixels; each squiggle is one ribbon polygon, so its joints don't notch.
module.exports = function (ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 22));
  var cx = Math.floor(w / 2);
  var cy = Math.floor(h / 2);
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);

  // --- grate (front view: top bar + hanging tines + bottom rail) ---
  var rackW = 2 * Math.floor(s * 0.30);
  var rackX = cx - rackW / 2;
  var rackY = cy + Math.floor(s * 0.07);
  var tineH = Math.floor(s * 0.12);

  ctx.drawLine(rackX, rackY, rackX + rackW, rackY);                 // top bar
  ctx.drawLine(rackX, rackY + tineH, rackX + rackW, rackY + tineH); // bottom rail
  var n = 5;
  for (var i = 0; i <= n; i++) {
    var tx = rackX + Math.round(i * rackW / n);
    ctx.drawLine(tx, rackY, tx, rackY + tineH);                     // tines
  }

  // --- legs: 1:2 splay, mirrored ---
  var legH = 2 * Math.floor(s * 0.085);
  var lY = rackY + tineH;
  var lx = rackX + Math.floor(rackW * 0.15), rxl = rackX + rackW - Math.floor(rackW * 0.15);
  ctx.drawLine(lx, lY, lx - legH / 2, lY + legH);
  ctx.drawLine(rxl, lY, rxl + legH / 2, lY + legH);

  // --- heat / smoke squiggles rising above the grate ---
  var waveBot = rackY - Math.floor(s * 0.05);
  var dx = Math.max(2, Math.round(s * 0.045)), dy = dx;      // 1:1 zigzag
  var hw = Math.max(2, t) / 2;                                 // half ribbon width (horizontal)
  var steps = 6;
  var cols = [cx - Math.floor(rackW * 0.28), cx, cx + Math.floor(rackW * 0.28)];
  for (var c = 0; c < cols.length; c++) {
    var x0 = cols[c] - Math.floor(dx / 2);
    var left = [], right = [];
    for (var k = 0; k <= steps; k++) {
      var xx = x0 + (k % 2) * dx, yy = waveBot - k * dy;
      left.push(xx - hw, yy);
      right.unshift(xx + hw, yy);
    }
    ctx.fillPolygon(left.concat(right));
  }
  ctx.setLineWidth(1);
};
