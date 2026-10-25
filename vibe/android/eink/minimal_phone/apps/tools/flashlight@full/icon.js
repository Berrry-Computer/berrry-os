// A flashlight on its side with a beam fanning out of the head.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cy = Math.floor(h / 2);
  var x0 = Math.floor(w / 2 - s * 0.42);
  var bodyW = Math.floor(s * 0.36), bodyH = Math.floor(s * 0.18);
  var headW = Math.floor(s * 0.14), headH = Math.floor(s * 0.32);
  ctx.setColor('#000000');
  // Body, with a white switch.
  ctx.fillRect(x0, cy - Math.floor(bodyH / 2), bodyW, bodyH);
  ctx.setColor('#ffffff');
  ctx.fillRect(x0 + Math.floor(bodyW * 0.35), cy - Math.floor(bodyH / 2) + t, Math.floor(bodyW * 0.25), t);
  ctx.setColor('#000000');
  // Flared head.
  var hx = x0 + bodyW;
  ctx.fillPolygon([hx, cy - bodyH / 2, hx + headW, cy - headH / 2, hx + headW, cy + headH / 2, hx, cy + bodyH / 2]);
  // Beam rays.
  ctx.setLineWidth(t);
  var bx = hx + headW + Math.floor(s * 0.06), len = Math.floor(s * 0.2);
  var angs = [-0.5, 0, 0.5];
  for (var i = 0; i < angs.length; i++) {
    var a = angs[i];
    ctx.drawLine(bx, cy + Math.sin(a) * s * 0.18, bx + Math.cos(a) * len, cy + Math.sin(a) * (s * 0.18 + len));
  }
  ctx.setLineWidth(1);
};
