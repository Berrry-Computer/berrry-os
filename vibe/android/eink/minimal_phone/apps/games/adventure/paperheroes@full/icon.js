// A heraldic shield, quartered, under a pennant: a Heroes-style banner.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2);
  var sw = Math.floor(s * 0.56), sh = Math.floor(s * 0.62);
  var x = cx - Math.floor(sw / 2), y = Math.floor(h / 2 - sh / 2 + s * 0.06);
  ctx.setColor('#000000');
  // Shield silhouette: flat top, straight sides, pointed bottom.
  function shield(inset) {
    var l = x + inset, r = x + sw - inset, top = y + inset, mid = y + sh * 0.55, bot = y + sh - inset * 1.6;
    return [l, top, r, top, r, mid, cx, bot, l, mid];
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
  var py = y - Math.floor(s * 0.04);
  ctx.fillRect(cx - Math.floor(t / 2), py - Math.floor(s * 0.2), t, Math.floor(s * 0.2));
  ctx.fillPolygon([cx, py - Math.floor(s * 0.2), cx + Math.floor(s * 0.18), py - Math.floor(s * 0.15), cx, py - Math.floor(s * 0.1)]);
};
