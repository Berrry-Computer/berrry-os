module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var cx = w / 2, cy = h / 2;

  ctx.setColor('#000000');

  // Head: solid filled circle (no concentric outlines — those dither on e-ink)
  var hr = s * 0.16;
  var headY = cy - s * 0.18;
  ctx.fillCircle(cx, headY, hr);

  // Shoulders/body: filled rounded rectangle clipped to a dome.
  // Use a filled polygon approximating a half-ellipse for the torso.
  var bw = s * 0.62;   // shoulder width
  var bh = s * 0.34;   // body height
  var bx = cx - bw / 2;
  var by = cy + s * 0.02;

  // Approximate dome with a polygon: bottom corners + arc across the top.
  var N = 18;
  var poly = [];
  // Top arc, left → right
  for (var i = 0; i <= N; i++) {
    var t = i / N;
    var a = Math.PI - t * Math.PI; // π down to 0
    var x = cx + Math.cos(a) * (bw / 2);
    var y = by + bh - Math.sin(a) * bh;
    poly.push(x, y);
  }
  // Bottom-right and bottom-left corners
  poly.push(bx + bw, by + bh);
  poly.push(bx, by + bh);
  ctx.fillPolygon(poly);
};
