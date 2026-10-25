// An admission ticket: notched sides, perforation, a star for "event".
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var tw = Math.floor(s * 0.84), th = Math.floor(s * 0.58);
  var x = Math.floor((w - tw) / 2), y = Math.floor((h - th) / 2);
  var nr = Math.floor(th * 0.18);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, tw, th);
  // Side notches: white bites with an outline only inside the ticket.
  ctx.setColor('#ffffff');
  ctx.fillCircle(x, y + th / 2, nr + Math.ceil(t / 2));
  ctx.fillCircle(x + tw, y + th / 2, nr + Math.ceil(t / 2));
  ctx.setColor('#000000');
  ctx.clip(x, y, tw, th);
  ctx.drawCircle(x, y + th / 2, nr);
  ctx.drawCircle(x + tw, y + th / 2, nr);
  ctx.unclip();
  // Perforation.
  var px = x + Math.floor(tw * 0.7), dash = Math.max(2, Math.floor(th / 9));
  for (var dy = y + dash; dy < y + th - dash; dy += dash * 2) ctx.fillRect(px - Math.floor(t / 2), dy, t, dash);
  // Five-point star on the main stub.
  var sx = x + tw * 0.36, sy = y + th / 2, R = th * 0.3, r = R * 0.42, pts = [];
  for (var i = 0; i < 10; i++) {
    var a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r : R;
    pts.push(sx + Math.cos(a) * rr, sy + Math.sin(a) * rr);
  }
  ctx.fillPolygon(pts);
  ctx.setLineWidth(1);
};
