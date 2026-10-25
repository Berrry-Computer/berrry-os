// Two chasing arrows around a circle: the refresh-mode test rig. Each arc
// ends at the top or bottom of the circle, where it runs horizontal, so the
// arrowhead is axis-aligned with 45-degree sides on whole pixels.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2), r = Math.round(s * 0.3);
  ctx.setColor('#000000');
  function pt(a, rr) { return [cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]; }
  // A smooth band from a0 to a1 (clockwise); a1 is straight up or down.
  // dir is +1 for a head pointing right (top), -1 for left (bottom).
  function arrow(a0, a1, dir) {
    var n = 16, band = [], i, p;
    for (i = 0; i <= n; i++) { p = pt(a0 + (a1 - a0) * i / n, r + t / 2); band.push(p[0], p[1]); }
    for (i = n; i >= 0; i--) { p = pt(a0 + (a1 - a0) * i / n, r - t / 2); band.push(p[0], p[1]); }
    ctx.fillPolygon(band);
    var W = Math.max(t * 2, Math.round(s * 0.11)), hy = cy - dir * r;
    ctx.fillPolygon([cx, hy - W, cx + dir * W, hy, cx, hy + W]);
  }
  arrow(Math.PI * 0.8, Math.PI * 1.5, 1);
  arrow(-Math.PI * 0.2, Math.PI * 0.5, -1);
};
