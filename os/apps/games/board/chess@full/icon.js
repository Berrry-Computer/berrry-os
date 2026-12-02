// Chess — king piece silhouette (solid): cross finial, orb, collar,
// flaring bell body, stepped base. Every part is mirrored about the pixel
// edge cx with whole-pixel half-widths (even widths), so the piece is exactly
// symmetric; the foot's flanks are a clean 1:2 slope.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var cx = Math.floor(w / 2);
  var t = Math.max(2, Math.floor(s / 18));
  var ht = Math.ceil(t / 2);                 // half of an even stroke
  function bar(half, y, hh) {                // centred bar, whole pixels
    ctx.fillRect(cx - half, Math.round(y), half * 2, Math.max(1, Math.round(hh)));
  }

  ctx.setColor('#000000');

  var totalH = s * 0.82;
  var topY = (h - totalH) / 2;
  var botY = Math.round(topY + totalH);

  // Cross finial.
  var crossVH = s * 0.17;
  ctx.fillRect(cx - ht, Math.round(topY), ht * 2, Math.round(crossVH));
  bar(Math.round(s * 0.095), topY + s * 0.045, t * 0.85);

  // Head orb: a polygon centred on the pixel edge cx (fillCircle is centred
  // on a pixel and would sit half a pixel off the axis).
  var headR = s * 0.10;
  var headCY = topY + crossVH + headR * 0.55;
  var orb = [], N0 = 32;
  for (var k = 0; k < N0; k++) {
    var a = k * 2 * Math.PI / N0;
    orb.push(cx + Math.cos(a) * headR, headCY + Math.sin(a) * headR);
  }
  ctx.fillPolygon(orb);

  // Collar.
  var collarY = headCY + headR;
  bar(Math.round(s * 0.10), collarY, t * 0.8);

  // Bell body: narrow neck flaring out to the skirt with a convex curve.
  var neckTop = collarY + t * 0.8 + s * 0.01;
  var skirtY = Math.round(botY - s * 0.13);
  var neckHalf = s * 0.075;
  var skirtHalf = Math.round(s * 0.21);
  var N = 12;
  function halfAt(f) { return neckHalf + (skirtHalf - neckHalf) * Math.pow(f, 1.7); }
  var poly = [];
  for (var i = 0; i <= N; i++) {           // left side, top -> bottom
    var f = i / N;
    var y = neckTop + (skirtY - neckTop) * f;
    poly.push(cx - halfAt(f), y);
  }
  for (var j = N; j >= 0; j--) {           // right side, bottom -> top
    var f2 = j / N;
    var y2 = neckTop + (skirtY - neckTop) * f2;
    poly.push(cx + halfAt(f2), y2);
  }
  ctx.fillPolygon(poly);

  // Stepped base: thin cap + wider foot with 1:2 (run:rise) flanks.
  var capH = Math.max(1, Math.round(t * 0.8));
  bar(skirtHalf, skirtY, capH);
  var footTop = skirtY + capH + Math.max(1, Math.round(s * 0.015));
  var run = Math.round((botY - footTop) / 2);
  ctx.fillPolygon([
    cx - skirtHalf, footTop,
    cx + skirtHalf, footTop,
    cx + skirtHalf + run, botY,
    cx - skirtHalf - run, botY
  ]);
};
