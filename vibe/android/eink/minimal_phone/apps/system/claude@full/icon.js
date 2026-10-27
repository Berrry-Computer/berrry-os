// Agent (the Claude Code / Codex session browser): a speech bubble with a
// four-point spark. Same bubble build as SMS (stroke-weight outline, solid
// 45-degree tail) but the tail sits on the right and the content is a spark
// instead of text lines, so the two read apart at a glance. The spark is one
// polygon mirrored about the bubble's centre on whole pixels.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 22));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  var bw = 2 * Math.round(S * 0.37), bh = 2 * Math.round(S * 0.27);
  var bx = cx - bw / 2, by = cy - bh / 2 - Math.round(S * 0.06);
  ctx.strokeRect(bx, by, bw, bh);

  // Tail, bottom right, 45-degree edge.
  var tailX = bx + bw - Math.round(bw * 0.28), tl = Math.round(S * 0.16);
  ctx.fillPolygon([tailX, by + bh - t, tailX - tl - t, by + bh - t, tailX, by + bh + tl]);

  // Spark centred in the bubble's inner box.
  var sx = bx + bw / 2, sy = by + bh / 2;
  var R = Math.round(bh * 0.36), r = Math.max(t, Math.round(R * 0.28));
  ctx.fillPolygon([
    sx, sy - R,  sx + r, sy - r,  sx + R, sy,  sx + r, sy + r,
    sx, sy + R,  sx - r, sy + r,  sx - R, sy,  sx - r, sy - r
  ]);
  ctx.setLineWidth(1);
};
