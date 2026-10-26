// A heraldic shield, quartered, under a pennant: a Heroes-style banner.
// The shield's point is an exact 45-degree V on whole pixels (even width, so
// the apex is symmetric) and the pennant's edges run at a clean 1:4.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2);
  var half = Math.floor(s * 0.28), sw = half * 2, sh = Math.floor(s * 0.62);
  var x = cx - half, y = Math.floor(h / 2 - sh / 2 + s * 0.06);
  var bot = y + sh;
  ctx.setColor('#000000');
  // Shield silhouette: flat top, straight sides, 45-degree point.
  var d = Math.round(t * 1.5);   // inner tip sits d above the outer one (~t across the diagonal)
  function shield(inset) {
    var l = x + inset, r = x + sw - inset, top = y + inset;
    var tip = inset ? bot - d : bot;
    var mid = tip - (half - inset);
    return [l, top, r, top, r, mid, cx, tip, l, mid];
  }
  ctx.fillPolygon(shield(0));
  ctx.setColor('#ffffff');
  ctx.fillPolygon(shield(t));
  ctx.setColor('#000000');
  // Quarter it: fill top-left and bottom-right.
  var qx = cx, qy = y + Math.floor(sh * 0.42);
  ctx.fillRect(x + t, y + t, qx - x - t, qy - y - t);
  ctx.clip(qx, qy, sw, sh);
  ctx.fillPolygon(shield(t));
  ctx.unclip();
  ctx.fillRect(cx - Math.floor(t / 2), y, t, sh - t);
  ctx.fillRect(x, qy - Math.floor(t / 2), sw, t);
  // Pennant on a short pole above the shield.
  var py = y, ph = Math.floor(s * 0.2), fr = Math.max(1, Math.round(s * 0.05));
  ctx.fillRect(cx - Math.floor(t / 2), py - ph, t, ph);
  ctx.fillPolygon([cx, py - ph, cx + fr * 4, py - ph + fr, cx, py - ph + fr * 2]);
};
