module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 22));
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);
  // Voicemail mark: two reels joined by a flat bar along their bottoms
  var r = S * 0.19;
  var lx = cx - S * 0.24, rx = cx + S * 0.24;
  ctx.drawCircle(lx, cy, r);
  ctx.drawCircle(rx, cy, r);
  ctx.fillRect(lx, cy + r - t, rx - lx, t);
  ctx.setLineWidth(1);
};
