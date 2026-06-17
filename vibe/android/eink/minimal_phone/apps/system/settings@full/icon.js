module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));

  // Proper gear: outer body with rectangular teeth, then a circular hole through the middle.
  // Build the gear silhouette as ONE filled polygon walking around the outer rim,
  // sampling between "tooth" and "valley" radii. Then punch a white hole for the center.

  var teeth = 8;
  var rOuter = s * 0.36;        // tooth tip radius
  var rValley = s * 0.27;       // between-teeth radius
  var rHole = s * 0.13;         // inner hole radius

  // Each tooth occupies a slice of (2π/teeth). Within the slice, the radius is:
  // - rOuter for the middle portion of the slice (the tooth tip)
  // - rValley for the outer portion of the slice (the valley)
  // Use a small ramp on each side of the tooth for a clean trapezoidal profile.
  var slice = (Math.PI * 2) / teeth;
  var toothHalf = slice * 0.30;   // half-width of tooth tip
  var rampHalf = slice * 0.06;    // ramp width on each side
  var N = teeth * 12;             // samples around the rim

  var poly = [];
  for (var i = 0; i < N; i++) {
    var a = (i / N) * Math.PI * 2;
    // Position within the current slice, in [-slice/2, slice/2] centered on a tooth
    var local = ((a + slice / 2) % slice) - slice / 2;
    var r;
    if (Math.abs(local) <= toothHalf) {
      r = rOuter;
    } else if (Math.abs(local) <= toothHalf + rampHalf) {
      // Linear ramp from tip to valley
      var d = (Math.abs(local) - toothHalf) / rampHalf;
      r = rOuter + (rValley - rOuter) * d;
    } else {
      r = rValley;
    }
    poly.push(cx + Math.cos(a) * r);
    poly.push(cy + Math.sin(a) * r);
  }
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  for (var i = 0; i < poly.length; i += 2) {
    var j = (i + 2) % poly.length;
    ctx.drawLine(poly[i], poly[i + 1], poly[j], poly[j + 1]);
  }

  // Center hole (white)
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(cx, cy, rHole);

  // Black rim around the hole for crispness
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.drawCircle(cx, cy, rHole);
};
