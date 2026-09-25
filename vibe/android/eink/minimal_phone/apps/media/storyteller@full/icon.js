// Storyteller — an open book with a spark above it (a tale conjured on the fly).
// Distinct from Reader's closed book: this one is fanned open + emits a spark.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 26));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);

  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // Open book: two fanned pages meeting at a central spine, lower half.
  var bw = Math.floor(s * 0.56);
  var bh = Math.floor(s * 0.30);
  var bx = cx - Math.floor(bw / 2);
  var by = cy + Math.floor(s * 0.06);
  var lift = Math.floor(bh * 0.5); // outer page corners rise above the spine

  // Left page.
  ctx.drawLine(cx, by, bx, by - lift);
  ctx.drawLine(bx, by - lift, bx, by + bh - lift);
  ctx.drawLine(bx, by + bh - lift, cx, by + bh);
  // Right page (mirror).
  ctx.drawLine(cx, by, bx + bw, by - lift);
  ctx.drawLine(bx + bw, by - lift, bx + bw, by + bh - lift);
  ctx.drawLine(bx + bw, by + bh - lift, cx, by + bh);
  // Spine.
  ctx.drawLine(cx, by, cx, by + bh);

  // A four-point spark above the book — the story appearing.
  var sx = cx, sy = cy - Math.floor(s * 0.26);
  var r = Math.floor(s * 0.13);
  var r2 = Math.floor(r * 0.34);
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
};
