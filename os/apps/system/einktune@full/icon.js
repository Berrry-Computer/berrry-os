// A screen showing a half-black/half-white contrast disc: display tuning.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var bw = Math.floor(s * 0.6), bh = Math.floor(s * 0.76);
  var x = Math.floor((w - bw) / 2), y = Math.floor((h - bh) / 2);
  var cx = Math.floor(w / 2), cy = y + Math.floor(bh * 0.44), r = Math.floor(bw * 0.3);
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, bw, bh);
  // Left half of the disc filled, right half outlined.
  ctx.clip(cx - r - t, cy - r - t, r + t, r * 2 + t * 2);
  ctx.fillCircle(cx, cy, r);
  ctx.unclip();
  ctx.drawCircle(cx, cy, r);
  // Home bar.
  ctx.fillRect(cx - Math.floor(bw * 0.15), y + bh - t * 3, Math.floor(bw * 0.3), t);
  ctx.setLineWidth(1);
};
