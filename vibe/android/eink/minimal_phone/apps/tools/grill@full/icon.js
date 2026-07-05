// Grill app icon: a front-view BBQ grate on legs with heat/smoke rising —
// the universal "grilling" glyph. All strokes black on white for e-ink.
module.exports = function (ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 22));
  var cx = Math.floor(w / 2);
  var cy = Math.floor(h / 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // --- grate (front view: top bar + hanging tines + bottom rail) ---
  var rackW = Math.floor(s * 0.60);
  var rackX = cx - Math.floor(rackW / 2);
  var rackY = cy + Math.floor(s * 0.07);
  var tineH = Math.floor(s * 0.12);

  ctx.drawLine(rackX, rackY, rackX + rackW, rackY);                 // top bar
  ctx.drawLine(rackX, rackY + tineH, rackX + rackW, rackY + tineH); // bottom rail
  var n = 5;
  for (var i = 0; i <= n; i++) {
    var tx = rackX + Math.round(i * rackW / n);
    ctx.drawLine(tx, rackY, tx, rackY + tineH);                     // tines
  }

  // --- legs ---
  var legH = Math.floor(s * 0.17);
  var lY = rackY + tineH;
  ctx.drawLine(rackX + Math.floor(rackW * 0.15), lY, rackX + Math.floor(rackW * 0.03), lY + legH);
  ctx.drawLine(rackX + Math.floor(rackW * 0.85), lY, rackX + Math.floor(rackW * 0.97), lY + legH);

  // --- heat / smoke waves rising above the grate ---
  var waveBot = rackY - Math.floor(s * 0.05);
  var waveTop = rackY - Math.floor(s * 0.32);
  var amp = Math.floor(s * 0.045);
  ctx.setLineWidth(Math.max(2, Math.floor(t * 0.85)));
  var cols = [cx - Math.floor(rackW * 0.28), cx, cx + Math.floor(rackW * 0.28)];
  var steps = 6;
  for (var c = 0; c < cols.length; c++) {
    var bx = cols[c];
    var px = bx, py = waveBot;
    for (var k = 1; k <= steps; k++) {
      var yy = waveBot + (waveTop - waveBot) * k / steps;
      var xx = bx + Math.round(Math.sin(k * Math.PI / 1.5) * amp);
      ctx.drawLine(px, py, xx, yy);
      px = xx; py = yy;
    }
  }
};
