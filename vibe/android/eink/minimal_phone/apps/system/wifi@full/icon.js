module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 18)); // bold
  var by = h / 2 + S * 0.22; // base point of the fan
  ctx.setColor('#000000');
  // Concentric arcs (top halves only) — the classic wifi fan, drawn thick
  ctx.setLineWidth(t);
  ctx.clip(cx - S * 0.5, by - S * 0.5, S, S * 0.5 + t);
  ctx.drawCircle(cx, by, S * 0.14);
  ctx.drawCircle(cx, by, S * 0.28);
  ctx.drawCircle(cx, by, S * 0.42);
  ctx.unclip();
  ctx.setLineWidth(1);
  // Source dot
  ctx.fillCircle(cx, by, Math.max(3, Math.floor(t * 0.8)));
};
