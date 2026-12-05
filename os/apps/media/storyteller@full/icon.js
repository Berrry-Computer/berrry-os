// Storyteller — an open book with a spark above it (a tale conjured on the fly).
// Distinct from Reader's closed book: this one is fanned open + emits a spark.
// Pages fan at a clean 1:2 slope and the spark's points at 2:1, all on whole
// pixels, so the diagonals step evenly on a 1-bit panel.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 26));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);

  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);

  // Open book: two fanned pages meeting at a central spine, lower half.
  var half = 2 * Math.floor(s * 0.14);  // page width, even
  var bh = Math.floor(s * 0.30);
  var bx = cx - half, ex = cx + half;
  var by = cy + Math.floor(s * 0.06);
  var lift = half / 2;                  // 1:2 — outer corners rise above the spine

  // Left page.
  ctx.drawLine(cx, by, bx, by - lift);
  ctx.drawLine(bx, by - lift, bx, by + bh - lift);
  ctx.drawLine(bx, by + bh - lift, cx, by + bh);
  // Right page (mirror).
  ctx.drawLine(cx, by, ex, by - lift);
  ctx.drawLine(ex, by - lift, ex, by + bh - lift);
  ctx.drawLine(ex, by + bh - lift, cx, by + bh);
  // Spine.
  ctx.drawLine(cx, by, cx, by + bh);

  // A four-point spark above the book — the story appearing. r is a multiple
  // of 3 so each point's flanks run at exactly 2:1; centred on the strokes' axis.
  // On an odd-width axis (x + 0.5) the 1:2 flanks would cross pixel centres
  // exactly; a quarter-pixel nudge down keeps the sampling off those ties.
  var sx = cx + (t % 2) / 2, sy = cy - Math.floor(s * 0.26) + (t % 2) / 4;
  var r = Math.max(3, 3 * Math.round(s * 0.13 / 3));
  var r2 = r / 3;
  ctx.fillPolygon([
    sx, sy - r,
    sx + r2, sy - r2,
    sx + r, sy,
    sx + r2, sy + r2,
    sx, sy + r,
    sx - r2, sy + r2,
    sx - r, sy,
    sx - r2, sy - r2
  ]);
  ctx.setLineWidth(1);
};
