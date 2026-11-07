// A four-step gray ramp under a drop: the panel's grays, being tuned.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var u = Math.floor(s * 0.36);
  var x0 = Math.floor(w / 2) - u, y0 = Math.floor(h / 2) - u;
  var bw = Math.floor(u * 2 / 4), bh = Math.floor(u * 0.6), by = y0 + u * 2 - bh;
  var grays = ['#FFFFFF', '#AAAAAA', '#555555', '#000000'];
  for (var i = 0; i < 4; i++) {
    ctx.setColor(grays[i]);
    ctx.fillRect(x0 + i * bw, by, bw, bh);
  }
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(x0, by, bw * 4, bh);
  ctx.setLineWidth(1);
  // Drop: a circle with a triangle on top.
  var cx = Math.floor(w / 2), r = Math.floor(u * 0.42), cy = y0 + Math.floor(u * 0.95);
  ctx.fillCircle(cx, cy, r);
  ctx.fillPolygon([cx, y0, cx + r, cy - Math.floor(r * 0.3), cx - r, cy - Math.floor(r * 0.3)]);
};
