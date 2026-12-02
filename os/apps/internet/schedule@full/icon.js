// Schedule: parallel tracks on a time axis. A ruled axis with hour ticks on the
// left, then two track columns of event blocks (solid = starred/now, outlined =
// planned) at staggered times, the shape the app draws. Whole pixels throughout.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var half = Math.round(s * 0.36);
  var x0 = cx - half, x1 = cx + half;          // overall extent
  var y0 = cy - half, y1 = cy + half;
  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // Time axis with three hour ticks.
  var tick = Math.round(s * 0.08);
  var ax = x0 + tick;
  ctx.fillRect(ax, y0, t, y1 - y0);
  for (var i = 0; i < 3; i++) {
    var ty = y0 + Math.round((y1 - y0 - t) * (i + 0.5) / 3);
    ctx.fillRect(x0, ty, tick, t);
  }

  // Two tracks.
  var gap = Math.round(s * 0.06);
  var tx = ax + t + gap;
  var colW = Math.floor((x1 - tx - gap) / 2);
  function at(f) { return y0 + Math.round((y1 - y0) * f); }
  // Track A: solid block early, outlined block late.
  ctx.fillRect(tx, at(0.0), colW, at(0.38) - at(0.0));
  ctx.strokeRect(tx, at(0.52), colW, at(1.0) - at(0.52));
  // Track B: outlined block, then solid block.
  var bx = tx + colW + gap;
  ctx.strokeRect(bx, at(0.18), colW, at(0.62) - at(0.18));
  ctx.fillRect(bx, at(0.76), colW, at(1.0) - at(0.76));
  ctx.setLineWidth(1);
};
