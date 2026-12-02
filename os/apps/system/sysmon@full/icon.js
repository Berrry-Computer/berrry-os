// A framed line graph with a peak.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var pad = Math.floor(s * 0.16);
  var x = Math.floor((w - s) / 2) + pad, y = Math.floor((h - s) / 2) + pad;
  var bw = s - pad * 2, bh = Math.floor((s - pad * 2) * 0.8);
  y += Math.floor((s - pad * 2 - bh) / 2);
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, bw, bh);
  var f = [0.75, 0.6, 0.68, 0.25, 0.5, 0.4, 0.55];
  var pts = [];
  for (var i = 0; i < f.length; i++) {
    pts.push(x + t + Math.round(i * (bw - t * 2) / (f.length - 1)), y + Math.round(f[i] * bh));
  }
  ctx.setLineJoin('round');
  ctx.setLineWidth(Math.max(2, Math.floor(t * 1.3)));
  ctx.strokePolyline(pts, false);
  ctx.setLineWidth(1);
};
