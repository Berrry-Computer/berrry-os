// Two opposed arrows: convert either way. Whole pixels, 45-degree heads.
module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = Math.floor(W / 2), cy = Math.floor(H / 2);
  var s = Math.min(W, H);
  var t = Math.max(2, Math.floor(s / 25));
  var halfW = Math.round(s * 0.36);
  var gap = Math.round(s * 0.13);
  var head = Math.round(s * 0.13);

  ctx.setColor(THEME.ink);

  // Top arrow: pointing right
  var yTop = cy - gap;
  var shaft = t;
  ctx.fillRect(cx - halfW, yTop - Math.floor(shaft / 2), halfW * 2 - head, shaft);
  // Right-pointing head
  ctx.fillPolygon([
    cx + halfW, yTop,
    cx + halfW - head, yTop - head,
    cx + halfW - head, yTop + head
  ]);

  // Bottom arrow: pointing left
  var yBot = cy + gap;
  ctx.fillRect(cx - halfW + head, yBot - Math.floor(shaft / 2), halfW * 2 - head, shaft);
  ctx.fillPolygon([
    cx - halfW, yBot,
    cx - halfW + head, yBot - head,
    cx - halfW + head, yBot + head
  ]);
};
