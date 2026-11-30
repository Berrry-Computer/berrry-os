// Orrery: a rayed sun, two orbits, a planet with its night side filled and
// a moon on the outer orbit. 1-bit, strokes from the icon size.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h);
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var t = Math.max(2, Math.floor(s / 28));
  var r1 = Math.floor(s * 0.25), r2 = Math.floor(s * 0.40), sr = Math.max(3, Math.floor(s * 0.09));
  ctx.setAntialias(true);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.drawCircle(cx, cy, r1);
  ctx.drawCircle(cx, cy, r2);
  ctx.setLineWidth(Math.max(1, t - 1));
  for (var i = 0; i < 8; i++) {
    var a = i * Math.PI / 4;
    ctx.drawLine(cx + Math.cos(a) * sr * 1.35, cy + Math.sin(a) * sr * 1.35,
                 cx + Math.cos(a) * sr * 1.9, cy + Math.sin(a) * sr * 1.9);
  }
  ctx.fillCircle(cx, cy, sr);
  // inner planet up-left, lit toward the sun (its far half filled)
  var pa = -2.3, pr = Math.max(3, Math.floor(s * 0.075));
  var px = cx + Math.cos(pa) * r1, py = cy + Math.sin(pa) * r1;
  ctx.setColor('#FFFFFF'); ctx.fillCircle(px, py, pr + t);
  ctx.setColor('#000000');
  ctx.setLineWidth(t); ctx.drawCircle(px, py, pr);
  ctx.beginPath();
  ctx.arc(px, py, pr, pa - Math.PI / 2, pa + Math.PI / 2, false);
  ctx.closePath();
  ctx.fill('nonzero');
  // outer planet down-right, solid, with a moon
  var qa = 0.6, qr = Math.max(3, Math.floor(s * 0.06));
  var qx = cx + Math.cos(qa) * r2, qy = cy + Math.sin(qa) * r2;
  ctx.setColor('#FFFFFF'); ctx.fillCircle(qx, qy, qr + t);
  ctx.setColor('#000000'); ctx.fillCircle(qx, qy, qr);
  ctx.fillCircle(qx + qr * 2.1, qy - qr * 1.2, Math.max(2, Math.floor(qr / 2)));
  ctx.setLineWidth(1);
  ctx.setAntialias(false);
};
