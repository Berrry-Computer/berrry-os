module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var cx = w / 2, cy = h / 2;
  var t = Math.max(2, Math.floor(s / 25));

  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);

  // Head: outline circle to match the rest of the launcher set.
  var hr = s * 0.16;
  var headY = cy - s * 0.18;
  ctx.drawCircle(cx, headY, hr);

  // Shoulders/body: outline a half-ellipse torso with the same geometry.
  var bw = s * 0.62;   // shoulder width
  var bh = s * 0.34;   // body height
  var bx = cx - bw / 2;
  var by = cy + s * 0.02;

  // Approximate dome with a polygon: bottom corners + arc across the top.
  var N = 18;
  var poly = [];
  // Top arc, left → right
  for (var i = 0; i <= N; i++) {
    var u = i / N;
    var a = Math.PI - u * Math.PI; // π down to 0
    var x = cx + Math.cos(a) * (bw / 2);
    var y = by + bh - Math.sin(a) * bh;
    poly.push(x, y);
  }
  // Bottom-right and bottom-left corners
  poly.push(bx + bw, by + bh);
  poly.push(bx, by + bh);
  for (var i = 0; i < poly.length; i += 2) {
    var j = (i + 2) % poly.length;
    ctx.drawLine(poly[i], poly[i + 1], poly[j], poly[j + 1]);
  }
};
