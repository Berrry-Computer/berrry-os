// Tuner — needle gauge / VU meter dial (the classic guitar-tuner display):
// a half-circle dial with tick marks and a needle pointing up to "in tune".
// The dial is one band polygon (no segment kinks); ticks sit on clean
// directions (1:1, 3:1, vertical) and the needle at 5:1, all from whole-pixel
// steps, so every diagonal steps evenly on a 1-bit panel.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(3, Math.floor(s / 16));
  var cx = Math.floor(w / 2);
  var oy = Math.round(h / 2 + s * 0.24);   // needle pivot, low-center
  var R = Math.round(s * 0.40);
  var ax = cx + (t % 2) / 2, ay = oy + (t % 2) / 2;   // where a t-wide line is centred

  ctx.setColor('#000000');

  // Dial arc, 35..145 degrees, as one band.
  var a0 = 35, a1 = 145, N = 48, rad = Math.PI / 180, pts = [], i, a;
  for (i = 0; i <= N; i++) { a = (a0 + (a1 - a0) * i / N) * rad; pts.push(ax + Math.cos(a) * (R + t / 2), ay - Math.sin(a) * (R + t / 2)); }
  for (i = N; i >= 0; i--) { a = (a0 + (a1 - a0) * i / N) * rad; pts.push(ax + Math.cos(a) * (R - t / 2), ay - Math.sin(a) * (R - t / 2)); }
  ctx.fillPolygon(pts);

  // A point k whole steps from the pivot along integer direction (dx, dy).
  function stroke(dx, dy, rIn, rOut) {
    var len = Math.sqrt(dx * dx + dy * dy);
    var k0 = Math.round(rIn / len), k1 = Math.round(rOut / len);
    ctx.drawLine(cx + dx * k0, oy - dy * k0, cx + dx * k1, oy - dy * k1);
  }

  // Tick marks; the center one (in-tune) is longer.
  var tw = Math.max(1, Math.floor(t * 0.7));
  var dirs = [[1, 1], [1, 3], [-1, 3], [-1, 1]];
  ctx.setLineWidth(tw);
  for (var k = 0; k < dirs.length; k++) stroke(dirs[k][0], dirs[k][1], R - s * 0.10, R);
  ctx.setLineWidth(t);
  stroke(0, 1, R - s * 0.16, R);

  // Needle, tilted off-center (5:1) so it reads as a live meter needle (not
  // the center tick) + pivot hub.
  stroke(1, 5, 0, R - s * 0.06);
  ctx.fillCircle(cx, oy, Math.max(2, Math.floor(t * 1.4)));
  ctx.setLineWidth(1);
};
