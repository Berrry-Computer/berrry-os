module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = W / 2, cy = H / 2;
  var s = Math.min(W, H);
  var t = Math.max(2, Math.floor(s / 25));
  var halfW = s * 0.32;
  var gap = s * 0.10;
  var head = s * 0.10;

  ctx.setColor('#000000');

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
