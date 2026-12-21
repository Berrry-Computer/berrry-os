// Monochrome allocation gauge icon: three horizontal usage bars with a pace line.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var pad = Math.round(s * 0.14);
  var bx = Math.round((w - s) / 2) + pad;
  var by = Math.round((h - s) / 2) + pad;
  var bw = s - pad * 2;
  var bh = s - pad * 2;
  var t = Math.max(2, Math.floor(s / 28));

  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);

  // Outer card frame
  ctx.strokeRect(bx, by, bw, bh);

  // Three provider usage bars inside
  var innerPad = Math.max(4, Math.round(bw * 0.14));
  var barX = bx + innerPad;
  var barW = bw - innerPad * 2;
  var barH = Math.max(4, Math.round(bh * 0.14));
  var gap = Math.round((bh - innerPad * 2 - barH * 3) / 2);
  var fills = [0.82, 0.36, 0.62];

  for (var i = 0; i < 3; i++) {
    var ry = by + innerPad + i * (barH + gap);
    ctx.strokeRect(barX, ry, barW, barH);
    ctx.fillRect(barX, ry, Math.max(t, Math.round(barW * fills[i])), barH);
  }

  // Vertical pace marker crossing the bars (with white halo on filled portions)
  var paceX = barX + Math.round(barW * 0.65);
  var topY = by + Math.max(2, innerPad - t * 2);
  var botY = by + bh - Math.max(2, innerPad - t * 2);
  ctx.setColor(THEME.bg);
  ctx.fillRect(paceX - t, topY, t * 3, botY - topY);
  ctx.setColor(THEME.ink);
  ctx.fillRect(paceX, topY, Math.max(2, t), botY - topY);
  ctx.setLineWidth(1);
};
