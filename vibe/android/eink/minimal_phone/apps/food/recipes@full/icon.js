// A lidded cooking pot with side handles.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2);
  var pw = Math.round(s * 0.3) * 2, ph = Math.round(s * 0.38);
  var x = cx - pw / 2, y = Math.round(h / 2 - s * 0.06);
  ctx.setColor('#000000');
  // Body, and a white band for the rim.
  ctx.fillRect(x, y, pw, ph);
  ctx.setColor('#ffffff');
  ctx.fillRect(x + t, y + Math.round(s * 0.08), pw - t * 2, Math.max(1, Math.floor(t / 2)));
  ctx.setColor('#000000');
  // Handles.
  var hy = y + Math.round(s * 0.1), hw = Math.round(s * 0.09), hh = Math.round(s * 0.07);
  ctx.fillRect(x - hw, hy, hw, hh);
  ctx.fillRect(x + pw, hy, hw, hh);
  // Lid: a shallow dome over the rim, then a knob.
  var ly = y - t;
  var lid = [], lr = pw / 2 + Math.round(s * 0.04);
  for (var i = 0; i <= 12; i++) { var a = Math.PI + Math.PI * i / 12; lid.push(cx + Math.cos(a) * lr, ly + Math.sin(a) * s * 0.13); }
  ctx.fillPolygon(lid);
  var kw = Math.round(s * 0.06);
  ctx.fillRect(cx - kw, ly - Math.round(s * 0.2), kw * 2, Math.round(s * 0.09));
};
