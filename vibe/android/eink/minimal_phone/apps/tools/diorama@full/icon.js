// A paper diorama: a sun, an outlined far range, and two solid ridges in
// front of it, each cut out from the one behind by a white rim.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var u = Math.floor(s * 0.38);                 // half the drawing's extent
  var x0 = Math.floor(w / 2) - u, y0 = Math.floor(h / 2) - u;
  var x1 = x0 + u * 2, y1 = y0 + u * 2;
  function P(fx, fy) { return [Math.round(x0 + fx * u), Math.round(y0 + fy * u)]; }
  function poly(list) { var out = []; for (var i = 0; i < list.length; i++) out.push(list[i][0], list[i][1]); return out; }
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  var sun = P(1.62, 0.32);
  ctx.fillCircle(sun[0], sun[1], Math.round(u * 0.2));
  // Far range, outlined.
  ctx.strokePolyline(poly([P(0, 1.05), P(0.55, 0.3), P(0.9, 0.7), P(1.2, 0.5), P(2, 1.2)]), false);
  // Middle ridge, solid, with a white rim.
  var mid = [P(0, 1.3), P(0.75, 1.0), P(1.35, 1.15), P(2, 0.95)];
  ctx.fillPolygon(poly(mid.concat([[x1, y1], [x0, y1]])));
  ctx.setColor('#FFFFFF');
  ctx.strokePolyline(poly(mid), false);
  // Foreground bank, solid, rimmed the same way.
  var front = [P(0, 1.62), P(0.6, 1.5), P(1.3, 1.68), P(2, 1.55)];
  ctx.strokePolyline(poly(front), false);
  ctx.setColor('#000000');
  ctx.fillPolygon(poly(front.concat([[x1, y1], [x0, y1]])));
  ctx.setLineWidth(1);
};
