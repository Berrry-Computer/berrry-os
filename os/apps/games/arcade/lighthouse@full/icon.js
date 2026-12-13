// A lighthouse on a rock, its beam a wedge to the upper right, a boat below it.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  ctx.setAntialias(true);
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);
  var tx = cx - s * 0.18, base = cy + s * 0.30, top = cy - s * 0.18;
  // beam: an open wedge from the lamp
  ctx.drawLine(tx, top, cx + s * 0.42, top - s * 0.26);
  ctx.drawLine(tx, top, cx + s * 0.42, top + s * 0.06);
  // tower: tapered body, outlined, one filled band
  var body = [tx - s * 0.1, base, tx - s * 0.06, top + s * 0.06, tx + s * 0.06, top + s * 0.06, tx + s * 0.1, base];
  ctx.setColor(THEME.bg); ctx.fillPolygon(body);
  ctx.setColor(THEME.ink); ctx.strokePolyline(body, true);
  ctx.fillPolygon([tx - s * 0.085, cy + s * 0.12, tx - s * 0.075, cy + s * 0.02, tx + s * 0.075, cy + s * 0.02, tx + s * 0.085, cy + s * 0.12]);
  // lamp room and roof
  ctx.fillCircle(tx, top, s * 0.055);
  ctx.fillPolygon([tx - s * 0.07, top - s * 0.05, tx, top - s * 0.14, tx + s * 0.07, top - s * 0.05]);
  // rock and sea line
  ctx.drawLine(cx - s * 0.42, base, cx + s * 0.42, base);
  // a small boat on the water to the right
  var bx = cx + s * 0.2, by = cy + s * 0.2;
  ctx.fillPolygon([bx - s * 0.14, by, bx + s * 0.14, by, bx + s * 0.09, by + s * 0.07, bx - s * 0.09, by + s * 0.07]);
  ctx.drawLine(bx, by, bx, by - s * 0.16);
  ctx.fillPolygon([bx + t / 2, by - s * 0.15, bx + s * 0.1, by - s * 0.03, bx + t / 2, by - s * 0.03]);
  ctx.setLineWidth(1);
};
