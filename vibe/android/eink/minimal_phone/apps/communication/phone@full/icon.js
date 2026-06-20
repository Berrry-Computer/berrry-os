module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));

  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // Handset outline, tilted -45°. Keep the same silhouette, but render it as
  // a stroke-based icon so it matches the rest of the launcher set.
  // Local frame: handset runs along +Y axis; +X is "outside" of the curve.

  var L = s * 0.78;            // total length
  var padW = s * 0.20;         // pad width (wide end)
  var neckW = s * 0.10;        // neck width (where pad meets shaft)
  var shaftW = s * 0.11;       // shaft thickness
  var padLen = s * 0.18;       // length of each pad
  var bow = s * 0.06;          // outward bow of the shaft (how curved)

  var ang = -Math.PI / 4;
  var ca = Math.cos(ang), sa = Math.sin(ang);
  function tx(x, y) { return cx + x * ca - y * sa; }
  function ty(x, y) { return cy + x * sa + y * ca; }

  var half = L / 2;
  // Y coordinates: -half (ear end) → -half+padLen (neck) → +half-padLen (neck) → +half (mouth end)
  var yEarTip = -half;
  var yEarNeck = -half + padLen;
  var yMouthNeck = half - padLen;
  var yMouthTip = half;

  // Outside (curved/outer) edge — x is positive, with bow added near the middle.
  // Use a smooth bow: at the neck the outside is shaftW/2, bulging to shaftW/2 + bow at midpoint.
  function outerX(y) {
    // Only the shaft section bows; pads sit flat.
    if (y <= yEarNeck) {
      // Inside the ear pad: outer edge at padW/2
      return padW / 2;
    } else if (y >= yMouthNeck) {
      return padW / 2;
    } else {
      // Shaft: cosine bow from neck (shaftW/2) to mid (shaftW/2 + bow)
      var t = (y - yEarNeck) / (yMouthNeck - yEarNeck); // 0 → 1
      var bulge = Math.sin(t * Math.PI) * bow;
      return shaftW / 2 + bulge;
    }
  }
  // Inside edge (concave side facing toward you when held): bows inward.
  function innerX(y) {
    if (y <= yEarNeck) return -padW / 2;
    if (y >= yMouthNeck) return -padW / 2;
    var t = (y - yEarNeck) / (yMouthNeck - yEarNeck);
    var bulge = Math.sin(t * Math.PI) * bow;
    return -shaftW / 2 + bulge; // inner edge moves toward outer (handset curves outward)
  }

  // Build polygon clockwise: outer edge from ear-tip → mouth-tip, then inner edge back.
  var poly = [];
  var N = 14;

  // Traverse the full outline in order.
  poly = [];
  // Start at ear-tip outer corner, go along outer edge down to mouth-tip
  poly.push(tx(padW / 2, yEarTip), ty(padW / 2, yEarTip));
  // Ear pad outer side down to neck
  poly.push(tx(padW / 2, yEarNeck), ty(padW / 2, yEarNeck));
  // Shaft outer edge (bowed), sampled
  for (var i = 1; i < N; i++) {
    var y = yEarNeck + (yMouthNeck - yEarNeck) * (i / N);
    var x = outerX(y);
    poly.push(tx(x, y), ty(x, y));
  }
  // Mouth pad outer side
  poly.push(tx(padW / 2, yMouthNeck), ty(padW / 2, yMouthNeck));
  poly.push(tx(padW / 2, yMouthTip), ty(padW / 2, yMouthTip));
  // Mouth pad bottom
  poly.push(tx(-padW / 2, yMouthTip), ty(-padW / 2, yMouthTip));
  // Mouth pad inner side up to neck
  poly.push(tx(-padW / 2, yMouthNeck), ty(-padW / 2, yMouthNeck));
  // Shaft inner edge, sampled in reverse direction
  for (var i = N - 1; i > 0; i--) {
    var y = yEarNeck + (yMouthNeck - yEarNeck) * (i / N);
    var x = innerX(y);
    poly.push(tx(x, y), ty(x, y));
  }
  // Ear pad inner side
  poly.push(tx(-padW / 2, yEarNeck), ty(-padW / 2, yEarNeck));
  poly.push(tx(-padW / 2, yEarTip), ty(-padW / 2, yEarTip));

  for (var i = 0; i < poly.length; i += 2) {
    var j = (i + 2) % poly.length;
    ctx.drawLine(poly[i], poly[i + 1], poly[j], poly[j + 1]);
  }
};
