// Chess — king piece silhouette (solid): cross finial, orb, collar,
// flaring bell body, stepped base.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var cx = Math.floor(w / 2);
  var t = Math.max(2, Math.floor(s / 18));

  ctx.setColor('#000000');

  var totalH = s * 0.82;
  var topY = (h - totalH) / 2;
  var botY = topY + totalH;

  // Cross finial.
  var crossVH = s * 0.17;
  var crossBarW = s * 0.19;
  ctx.fillRect(Math.round(cx - t / 2), Math.round(topY), t, Math.round(crossVH));
  ctx.fillRect(Math.round(cx - crossBarW / 2), Math.round(topY + s * 0.045),
               Math.round(crossBarW), Math.round(t * 0.85));

  // Head orb.
  var headR = s * 0.10;
  var headCY = topY + crossVH + headR * 0.55;
  ctx.fillCircle(Math.round(cx), Math.round(headCY), Math.round(headR));

  // Collar.
  var collarW = s * 0.20;
  var collarY = headCY + headR;
  ctx.fillRect(Math.round(cx - collarW / 2), Math.round(collarY),
               Math.round(collarW), Math.round(t * 0.8));

  // Bell body: narrow neck flaring out to the skirt with a convex curve.
  var neckTop = collarY + t * 0.8 + s * 0.01;
  var skirtY = botY - s * 0.13;
  var neckHalf = s * 0.075;
  var skirtHalf = s * 0.21;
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

  // Stepped base: thin cap + wider foot.
  ctx.fillRect(Math.round(cx - skirtHalf), Math.round(skirtY),
               Math.round(skirtHalf * 2), Math.round(t * 0.8));
  var footHalf = s * 0.25;
  var footTop = skirtY + t * 0.8 + s * 0.015;
  ctx.fillPolygon([
    cx - skirtHalf, footTop,
    cx + skirtHalf, footTop,
    cx + footHalf, botY,
    cx - footHalf, botY
  ]);
};
