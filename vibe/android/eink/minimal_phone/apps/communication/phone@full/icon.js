module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h) * 0.42;
  var lw = Math.max(3, Math.round(Math.min(w, h) * 0.09));

  // Classic phone-handset glyph: a stroked arc with two solid pods at the ends.
  // Diagonal orientation matches familiar "phone" iconography while keeping the
  // visual weight in line with the other outline-style icons in the grid.
  var ang = -Math.PI / 4;
  var ca = Math.cos(ang), sa = Math.sin(ang);
  function rx(x, y) { return cx + x * ca - y * sa; }
  function ry(x, y) { return cy + x * sa + y * ca; }

  // Curved handle: sample a shallow arc bulging away from the wide ends
  var N = 12;
  ctx.setColor('#000000');
  ctx.setLineWidth(lw);
  var prevx = null, prevy = null;
  for (var i = 0; i <= N; i++) {
    var t = i / N;
    var y = -s * 0.7 + t * s * 1.4;
    var bulge = Math.sin(t * Math.PI) * s * 0.18;
    var px = rx(bulge, y);
    var py = ry(bulge, y);
    if (i > 0) ctx.drawLine(prevx, prevy, px, py);
    prevx = px; prevy = py;
  }

  // Earpiece (top) and mouthpiece (bottom) — small filled rounded caps
  var capR = s * 0.38;
  function cap(cyOffset) {
    var bulge = Math.sin(0.5 * Math.PI) * 0; // ignored
    var ex = rx(0, cyOffset);
    var ey = ry(0, cyOffset);
    ctx.fillCircle(ex, ey, capR);
  }
  cap(-s * 0.7);
  cap( s * 0.7);
};
