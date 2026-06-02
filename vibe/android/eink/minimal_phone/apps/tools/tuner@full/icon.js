// Tuning fork icon
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 22));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  ctx.setColor('#000000');

  // Fork geometry
  var tineLen = Math.floor(s * 0.45);
  var tineGap = Math.floor(s * 0.22);
  var tineTop = cy - Math.floor(tineLen * 0.55);
  var yokeY  = tineTop + tineLen;
  var stemLen = Math.floor(s * 0.30);
  var stemY  = yokeY;

  // Left tine
  ctx.fillRect(cx - tineGap - t, tineTop, t, tineLen);
  // Right tine
  ctx.fillRect(cx + tineGap, tineTop, t, tineLen);
  // Yoke (horizontal bar joining the tines)
  ctx.fillRect(cx - tineGap - t, yokeY - t, tineGap * 2 + t * 2, t);
  // Stem
  ctx.fillRect(cx - Math.floor(t / 2), stemY, t, stemLen);
  // Foot (small horizontal cap)
  var footW = Math.floor(s * 0.18);
  ctx.fillRect(cx - footW / 2, stemY + stemLen - t, footW, t);

  // Two tiny "ringing" arcs on either side of the upper tines to hint sound
  ctx.setLineWidth(Math.max(1, Math.floor(t / 2)));
  var arcR = Math.floor(s * 0.10);
  var arcY = tineTop + Math.floor(tineLen * 0.25);
  ctx.drawCircle(cx - tineGap - t - arcR - 2, arcY, arcR);
  ctx.drawCircle(cx + tineGap + t + arcR + 2, arcY, arcR);
};
