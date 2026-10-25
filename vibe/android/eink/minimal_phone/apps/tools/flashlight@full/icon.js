// A flashlight on its side with an even fan of rays from the lens. Whole-pixel
// coordinates and clean slopes (1:2 head flare; rays at 0, 1:2 and 1:1) so the
// diagonals step evenly on a 1-bit panel.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cy = Math.floor(h / 2);
  var x0 = Math.floor(w / 2 - s * 0.44);
  var bodyW = Math.floor(s * 0.34), bh = Math.floor(s * 0.1);   // half heights
  var flare = Math.floor(s * 0.075), hh = bh + flare, headW = flare * 2;
  ctx.setColor('#000000');
  // Body with a white switch.
  ctx.fillRect(x0, cy - bh, bodyW + t, bh * 2);
  ctx.setColor('#ffffff');
  ctx.fillRect(x0 + Math.floor(bodyW * 0.38), cy - bh + t, Math.floor(bodyW * 0.28), t);
  ctx.setColor('#000000');
  // Flared head and a lens rim.
  var hx = x0 + bodyW;
  ctx.fillPolygon([hx, cy - bh, hx + headW, cy - hh, hx + headW, cy + hh, hx, cy + bh]);
  ctx.fillRect(hx + headW, cy - hh, t, hh * 2);
  // Rays: five spokes along clean directions, starting a gap from the lens.
  var lx = hx + headW + t * 2, r0 = s * 0.06, r1 = s * 0.25;
  var dirs = [[1, 0], [2, 1], [1, 1]];
  ctx.setLineWidth(t);
  for (var i = -2; i <= 2; i++) {
    var d = dirs[Math.abs(i)], len = Math.sqrt(d[0] * d[0] + d[1] * d[1]);
    var ux = d[0] / len, uy = (i < 0 ? -d[1] : d[1]) / len;
    var oy = i === 0 ? 0 : (i < 0 ? -1 : 1) * Math.round(hh * 0.35 * Math.abs(i));
    ctx.drawLine(lx + ux * r0, cy + oy + uy * r0, lx + ux * r1, cy + oy + uy * r1);
  }
  ctx.setLineWidth(1);
};
