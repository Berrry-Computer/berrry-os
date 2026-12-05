// Chords — guitar chord diagram (nut + strings + frets + finger dots).
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));

  ctx.setColor(THEME.ink);

  var strings = 5;     // vertical lines
  var frets = 4;       // horizontal lines (below the nut)
  var gw = Math.floor(s * 0.66);
  var gh = Math.floor(s * 0.64);
  var x0 = Math.floor((w - gw) / 2);
  var y0 = Math.floor((h - gh) / 2) + Math.floor(s * 0.04);
  var colW = gw / (strings - 1);
  var rowH = gh / frets;

  // Nut (thick top bar).
  ctx.fillRect(x0, y0 - t, gw + t, t * 2);

  // Strings (vertical).
  ctx.setLineWidth(t);
  for (var c = 0; c < strings; c++) {
    var sx = Math.round(x0 + c * colW);
    ctx.drawLine(sx, y0, sx, y0 + gh);
  }
  // Frets (horizontal).
  for (var r = 1; r <= frets; r++) {
    var fy = Math.round(y0 + r * rowH);
    ctx.drawLine(x0, fy, x0 + gw, fy);
  }

  // Finger dots on a couple of intersections.
  var dotR = Math.max(2, Math.floor(s / 16));
  function dot(col, fret) {
    ctx.fillCircle(Math.round(x0 + col * colW),
                   Math.round(y0 + (fret - 0.5) * rowH), dotR);
  }
  dot(1, 2);
  dot(3, 1);
  dot(2, 3);
};
