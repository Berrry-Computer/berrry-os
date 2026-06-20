// Chess — king piece silhouette (solid), reads clearly vs a checkerboard.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var cx = Math.floor(w / 2);
  var t = Math.max(2, Math.floor(s / 16));

  ctx.setColor('#000000');

  var topY = Math.floor((h - s) / 2) + Math.floor(s * 0.06);
  var botY = Math.floor((h + s) / 2) - Math.floor(s * 0.08);

  // Cross at the crown.
  var crossH = Math.floor(s * 0.16);
  var crossW = Math.floor(s * 0.20);
  ctx.fillRect(cx - Math.floor(t / 2), topY, t, crossH);                 // vertical
  ctx.fillRect(cx - Math.floor(crossW / 2), topY + Math.floor(crossH * 0.32), crossW, t); // horizontal

  // Head / orb below the cross.
  var headR = Math.floor(s * 0.11);
  var headY = topY + crossH + headR - Math.floor(t * 0.3);
  ctx.fillCircle(cx, headY, headR);

  // Body: trapezoid flaring from neck down to the collar.
  var neckY = headY + headR - Math.floor(t * 0.2);
  var collarY = botY - Math.floor(s * 0.16);
  var neckHalf = Math.floor(s * 0.09);
  var collarHalf = Math.floor(s * 0.21);
  ctx.fillPolygon([
    cx - neckHalf, neckY,
    cx + neckHalf, neckY,
    cx + collarHalf, collarY,
    cx - collarHalf, collarY
  ]);

  // Collar + base.
  var baseHalf = Math.floor(s * 0.26);
  ctx.fillRect(cx - collarHalf, collarY, collarHalf * 2, Math.floor(t * 0.9));
  ctx.fillRect(cx - baseHalf, botY - Math.floor(s * 0.07), baseHalf * 2, Math.floor(s * 0.07));
};
