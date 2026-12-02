// A fish over two ripple rings, with a pebble line of sand underneath.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  ctx.setAntialias(true);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  // ripple rings behind the fish
  ctx.drawCircle(cx + s * 0.16, cy - s * 0.18, s * 0.10);
  ctx.drawCircle(cx + s * 0.16, cy - s * 0.18, s * 0.19);
  // fish body (white, outlined) and tail
  var bx = cx - s * 0.04, by = cy + s * 0.06, rx = s * 0.25, ry = s * 0.15;
  ctx.fillPolygon([bx - rx * 0.8, by, bx - rx * 1.55, by - ry * 1.0, bx - rx * 1.35, by, bx - rx * 1.55, by + ry * 1.0]);
  ctx.beginPath(); ctx.ellipse(bx, by, rx, ry, 0, 0, Math.PI * 2, false); ctx.closePath();
  ctx.setColor('#FFFFFF'); ctx.fill('nonzero');
  ctx.setColor('#000000'); ctx.stroke();
  ctx.fillRect(Math.round(bx - t / 2), Math.round(by - ry + t), t, Math.round(ry * 2 - t * 2));
  ctx.fillCircle(bx + rx * 0.55, by - ry * 0.25, Math.max(2, t * 0.9));
  // sand
  var y = Math.round(cy + s * 0.36);
  ctx.drawLine(cx - s * 0.38, y, cx + s * 0.38, y);
  for (var i = 0; i < 4; i++) ctx.fillCircle(cx - s * 0.28 + i * s * 0.19, y + t * 2, Math.max(1, t * 0.7));
  ctx.setLineWidth(1);
};
