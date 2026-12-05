// A lava lamp: tapered glass outlined, a cap and a base in solid black, and
// three wax blobs inside, two of them just about to merge.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 24));
  var cx = Math.floor(w / 2), top = Math.floor(h / 2 - s * 0.42), bot = Math.floor(h / 2 + s * 0.42);
  var capH = Math.round(s * 0.12), baseH = Math.round(s * 0.18);
  var gTop = top + capH, gBot = bot - baseH;
  var wTop = Math.round(s * 0.13), wBot = Math.round(s * 0.24);
  ctx.setColor(THEME.ink);
  // cap
  ctx.fillPolygon([cx - wTop + t, top, cx + wTop - t, top, cx + wTop, gTop, cx - wTop, gTop]);
  // base
  ctx.fillPolygon([cx - wBot, gBot, cx + wBot, gBot, cx + wBot + Math.round(s * 0.05), bot,
                   cx - wBot - Math.round(s * 0.05), bot]);
  // glass
  ctx.setLineWidth(t);
  ctx.strokePolyline([cx - wTop, gTop, cx - wBot, gBot, cx + wBot, gBot, cx + wTop, gTop], true);
  ctx.setLineWidth(1);
  // wax
  var gh = gBot - gTop;
  ctx.fillCircle(cx - Math.round(s * 0.04), gTop + Math.round(gh * 0.28), Math.round(s * 0.07));
  ctx.fillCircle(cx + Math.round(s * 0.05), gTop + Math.round(gh * 0.66), Math.round(s * 0.10));
  ctx.fillCircle(cx - Math.round(s * 0.06), gTop + Math.round(gh * 0.80), Math.round(s * 0.07));
};
