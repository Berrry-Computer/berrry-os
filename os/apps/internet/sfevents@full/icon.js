// An admission ticket: notched sides, perforation, a star for "event".
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var tw = Math.round(s * 0.42) * 2, th = Math.round(s * 0.28) * 2;
  var x = Math.floor((w - tw) / 2), y = Math.floor((h - th) / 2), my = y + th / 2;
  // Outline with a half-circle bite out of each side, as one polygon so the
  // notches stay inside the ticket.
  function ticket(ins, nr) {
    var l = x + ins, r = x + tw - ins, tp = y + ins, bt = y + th - ins, pts = [l, tp, r, tp], i, a;
    for (i = 0; i <= 8; i++) { a = -Math.PI / 2 - Math.PI * i / 8; pts.push(r + Math.cos(a) * nr, my + Math.sin(a) * nr); }
    pts.push(r, bt, l, bt);
    for (i = 0; i <= 8; i++) { a = Math.PI / 2 - Math.PI * i / 8; pts.push(l + Math.cos(a) * nr, my + Math.sin(a) * nr); }
    return pts;
  }
  var nr = Math.round(th * 0.12);
  ctx.setColor('#000000');
  ctx.fillPolygon(ticket(0, nr + t));
  ctx.setColor('#ffffff');
  ctx.fillPolygon(ticket(t, nr + t * 2));
  ctx.setColor('#000000');
  // Perforation.
  var px = Math.round(x + tw * 0.7), dash = Math.max(2, Math.round(th / 10));
  for (var dy = y + t + dash * 0.6; dy + dash < y + th - t; dy += dash * 1.8) ctx.fillRect(px - Math.floor(t / 2), Math.round(dy), t, dash);
  // Five-point star on the main stub.
  var sx = x + Math.round(tw * 0.37), sy = my, R = th * 0.28, r = R * 0.42, pts = [];
  for (var i = 0; i < 10; i++) {
    var a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r : R;
    pts.push(sx + Math.cos(a) * rr, sy + Math.sin(a) * rr);
  }
  ctx.fillPolygon(pts);
};
