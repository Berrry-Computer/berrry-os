module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 25));
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  // Speaker — outline box + cone, matching the launcher stroke family.
  var bx = cx - S * 0.30, bw = S * 0.12, bh = S * 0.22;
  ctx.strokeRect(bx, cy - bh / 2, bw, bh);
  ctx.drawLine(bx + bw, cy - bh / 2, bx + bw + S * 0.16, cy - S * 0.24);
  ctx.drawLine(bx + bw + S * 0.16, cy - S * 0.24, bx + bw + S * 0.16, cy + S * 0.24);
  ctx.drawLine(bx + bw + S * 0.16, cy + S * 0.24, bx + bw, cy + bh / 2);
  // Sound waves — clean right-side arcs
  var wcx = bx + bw + S * 0.24;
  ctx.clip(wcx, cy - S * 0.36, S * 0.44, S * 0.72);
  ctx.drawCircle(wcx, cy, S * 0.10);
  ctx.drawCircle(wcx, cy, S * 0.20);
  ctx.unclip();
  ctx.setLineWidth(1);
};
