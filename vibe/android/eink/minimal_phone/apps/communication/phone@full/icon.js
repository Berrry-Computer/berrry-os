// Phone — solid classic handset (the "call" glyph), tilted -45°.
// Filled (not outlined) so it reads as a handset, not a peanut, at icon size.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h);

  ctx.setColor('#000000');

  var L = s * 0.80;       // total length
  var padW = s * 0.30;    // ear/mouth pad width (flared)
  var shaftW = s * 0.12;  // shaft thickness
  var padLen = s * 0.20;  // pad length
  var bow = s * 0.11;     // outward bow of the shaft

  var ang = -Math.PI / 4;
  var ca = Math.cos(ang), sa = Math.sin(ang);
  function tx(x, y) { return cx + x * ca - y * sa; }
  function ty(x, y) { return cy + x * sa + y * ca; }

  var half = L / 2;
  var yEarTip = -half, yEarNeck = -half + padLen;
  var yMouthNeck = half - padLen, yMouthTip = half;

  function outerX(y) {
    if (y <= yEarNeck || y >= yMouthNeck) return padW / 2;
    var f = (y - yEarNeck) / (yMouthNeck - yEarNeck);
    return shaftW / 2 + Math.sin(f * Math.PI) * bow;
  }
  function innerX(y) {
    if (y <= yEarNeck || y >= yMouthNeck) return -padW / 2;
    var f = (y - yEarNeck) / (yMouthNeck - yEarNeck);
    return -shaftW / 2 + Math.sin(f * Math.PI) * bow;
  }

  var poly = [];
  var N = 16;
  poly.push(tx(padW / 2, yEarTip), ty(padW / 2, yEarTip));
  poly.push(tx(padW / 2, yEarNeck), ty(padW / 2, yEarNeck));
  for (var i = 1; i < N; i++) {
    var y = yEarNeck + (yMouthNeck - yEarNeck) * (i / N);
    poly.push(tx(outerX(y), y), ty(outerX(y), y));
  }
  poly.push(tx(padW / 2, yMouthNeck), ty(padW / 2, yMouthNeck));
  poly.push(tx(padW / 2, yMouthTip), ty(padW / 2, yMouthTip));
  poly.push(tx(-padW / 2, yMouthTip), ty(-padW / 2, yMouthTip));
  poly.push(tx(-padW / 2, yMouthNeck), ty(-padW / 2, yMouthNeck));
  for (var j = N - 1; j > 0; j--) {
    var y2 = yEarNeck + (yMouthNeck - yEarNeck) * (j / N);
    poly.push(tx(innerX(y2), y2), ty(innerX(y2), y2));
  }
  poly.push(tx(-padW / 2, yEarNeck), ty(-padW / 2, yEarNeck));
  poly.push(tx(-padW / 2, yEarTip), ty(-padW / 2, yEarTip));

  ctx.fillPolygon(poly);
};
