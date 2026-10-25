// A Catan-style hex tile with a number token in the middle.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 18));
  var cx = w / 2, cy = h / 2, R = s * 0.38;
  ctx.setColor('#000000');
  // Pointy-top hexagon: outer black, inner white leaves a thick rim.
  function hex(r) {
    var pts = [];
    for (var i = 0; i < 6; i++) {
      var a = -Math.PI / 2 + i * Math.PI / 3;
      pts.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    }
    return pts;
  }
  ctx.fillPolygon(hex(R));
  ctx.setColor('#ffffff');
  ctx.fillPolygon(hex(R - t * 1.2));
  ctx.setColor('#000000');
  // Number token.
  var tr = Math.floor(s * 0.17);
  ctx.fillCircle(cx, cy, tr);
  var fs = Math.floor(tr * 1.3);
  ctx.setColor('#ffffff');
  ctx.setFont(fs);
  var m = ctx.measureText('6');
  for (var d = 0; d < Math.max(1, Math.floor(t / 3)); d++) ctx.fillText('6', cx - m.width / 2 + d, cy - fs / 2);
  ctx.setColor('#000000');
};
