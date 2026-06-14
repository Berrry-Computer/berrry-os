module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 22));
  ctx.setColor('#000000');
  // Speaker — solid box + solid cone (bold silhouette)
  var bx = cx - S * 0.30, bw = S * 0.12, bh = S * 0.22;
  ctx.fillRect(bx, cy - bh / 2, bw, bh);
  ctx.fillPolygon([
    bx + bw, cy - bh / 2,
    bx + bw + S * 0.16, cy - S * 0.24,
    bx + bw + S * 0.16, cy + S * 0.24,
    bx + bw, cy + bh / 2
  ]);
  // Sound waves — thick right-side arcs
  var wcx = bx + bw + S * 0.18;
  ctx.setLineWidth(t);
  ctx.clip(wcx, cy - S * 0.4, S * 0.5, S * 0.8);
  ctx.drawCircle(wcx, cy, S * 0.14);
  ctx.drawCircle(wcx, cy, S * 0.26);
  ctx.unclip();
  ctx.setLineWidth(1);
};
