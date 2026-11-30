// A paper lantern hanging from a crook: a ribbed oval with caps, a short
// hook line, and four rays of light. Black strokes on white, like the other
// launcher icons.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h, s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.round(w / 2), cy = Math.round(h / 2 + s * 0.06);
  var rx = Math.round(s * 0.2), ry = Math.round(s * 0.24);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  // hook
  ctx.drawLine(cx, Math.round(cy - s * 0.44), cx, cy - ry - t);
  ctx.drawLine(cx, Math.round(cy - s * 0.44), Math.round(cx + s * 0.16), Math.round(cy - s * 0.44));
  // body and ribs
  ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2, false); ctx.stroke();
  ctx.beginPath(); ctx.ellipse(cx, cy, Math.round(rx * 0.45), ry, 0, 0, Math.PI * 2, false); ctx.stroke();
  // caps
  var cw = Math.round(rx * 1.1);
  ctx.fillRect(cx - Math.round(cw / 2), cy - ry - t, cw, t * 2);
  ctx.fillRect(cx - Math.round(cw / 2), cy + ry - t, cw, t * 2);
  // rays
  var r1 = rx + s * 0.08, r2 = rx + s * 0.17;
  for (var i = 0; i < 4; i++) {
    var a = (i < 2 ? -0.35 : 0.35) + (i % 2 ? Math.PI : 0);
    ctx.drawLine(Math.round(cx + Math.cos(a) * r1), Math.round(cy + Math.sin(a) * r1 * 1.1),
                 Math.round(cx + Math.cos(a) * r2), Math.round(cy + Math.sin(a) * r2 * 1.1));
  }
  ctx.setLineWidth(1);
};
