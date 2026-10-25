// A lidded cooking pot with side handles.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 18));
  var cx = w / 2;
  var pw = s * 0.6, ph = s * 0.38;
  var x = cx - pw / 2, y = h / 2 - s * 0.06;
  ctx.setColor('#000000');
  // Body with rounded bottom corners, and a white band for the rim.
  ctx.fillRoundRect(x, y, pw, ph, s * 0.08);
  ctx.fillRect(x, y, pw, s * 0.08);
  ctx.setColor('#ffffff');
  ctx.fillRect(x + t, y + s * 0.08, pw - t * 2, Math.max(1, Math.floor(t / 2)));
  ctx.setColor('#000000');
  // Handles.
  var hy = y + s * 0.1, hw = s * 0.09, hh = s * 0.07;
  ctx.fillRect(x - hw, hy, hw, hh);
  ctx.fillRect(x + pw, hy, hw, hh);
  // Lid: a shallow dome over the rim, then a knob.
  var ly = y - t;
  ctx.fillPolygon([x - s * 0.04, ly, x + pw * 0.18, ly - s * 0.1, x + pw * 0.82, ly - s * 0.1, x + pw + s * 0.04, ly]);
  ctx.fillRoundRect(cx - s * 0.06, ly - s * 0.18, s * 0.12, s * 0.09, s * 0.03);
};
