// Soccer icon: classic ball with outline circle, central black pentagon, and five
// black rim pentagons (edge-aligned) joined by short white seams. Avoids the
// "wagon wheel" look of long radial spokes.
function pentPoints(cx, cy, r, rot) {
  var p = [];
  for (var i = 0; i < 5; i++) {
    var a = rot + i * 2 * Math.PI / 5;
    p.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return p;
}
function flatten(pts) {
  var f = [];
  for (var i = 0; i < pts.length; i++) { f.push(pts[i][0], pts[i][1]); }
  return f;
}

module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = W / 2, cy = H / 2;
  var S = Math.min(W, H);
  var t = Math.max(2, Math.floor(S / 28));
  var R = S * 0.36;      // ball radius
  var rp = R * 0.34;     // central pentagon radius
  var up = -Math.PI / 2;

  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.drawCircle(cx, cy, R);

  // Central pentagon (point up).
  var cen = pentPoints(cx, cy, rp, up);
  ctx.fillPolygon(flatten(cen));

  // Rim pentagons sit along the central pentagon's EDGE normals (rotated 36deg
  // from its vertices), pushed out near the rim, pointing inward.
  var rimR = R * 0.70;   // distance of rim-pentagon centers
  var rimP = R * 0.26;   // rim pentagon size
  ctx.setLineWidth(Math.max(2, t - 1));
  for (var k = 0; k < 5; k++) {
    var na = up + Math.PI / 5 + k * 2 * Math.PI / 5; // edge-normal direction
    var rx = cx + Math.cos(na) * rimR;
    var ry = cy + Math.sin(na) * rimR;
    // point one vertex back toward the ball center
    var rim = pentPoints(rx, ry, rimP, na + Math.PI);
    ctx.fillPolygon(flatten(rim));
    // short seam linking the rim pentagon's inner vertex to the center pentagon
    var inner = rim[0]; // vertex pointing toward center (rot = na+PI => first pt inward)
    ctx.drawLine(inner[0], inner[1], cx + Math.cos(na) * rp * 0.9, cy + Math.sin(na) * rp * 0.9);
  }
  ctx.setLineWidth(1);
};
