module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 18));
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  // Mic capsule outline.
  var mw = S * 0.32, mh = S * 0.48;
  var mx = cx - mw / 2, my = cy - S * 0.38;
  if (ctx.fillRoundRect) {
    ctx.fillRoundRect(mx, my, mw, mh, mw / 2);
    ctx.setColor('#FFFFFF');
    ctx.fillRoundRect(mx + t, my + t, mw - t * 2, mh - t * 2, Math.max(1, mw / 2 - t));
    ctx.setColor('#000000');
  } else {
    ctx.fillRect(mx, my, mw, mh);
  }
  // Cradle — thick U (bottom half of a ring)
  var cr = S * 0.29, ccy = my + mh * 0.45;
  ctx.setLineWidth(t);
  ctx.clip(cx - cr - t, ccy, cr * 2 + t * 2, cr + t);
  ctx.drawCircle(cx, ccy, cr);
  ctx.unclip();
  // Stand + base
  ctx.setLineWidth(1);
  ctx.fillRect(cx - Math.floor(t / 2), ccy + cr - t, t, S * 0.11);
  ctx.fillRect(cx - S * 0.18, ccy + cr + S * 0.09, S * 0.36, t);
};
