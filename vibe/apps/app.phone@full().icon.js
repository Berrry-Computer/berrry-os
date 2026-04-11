module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var s = Math.min(w, h) * 0.44;
  var ang = -Math.PI / 4;
  var ca = Math.cos(ang), sa = Math.sin(ang);
  function rx(x, y) { return cx + x * ca - y * sa; }
  function ry(x, y) { return cy + x * sa + y * ca; }

  // Define the handset profile: width at each height
  // Smooth taper from wide ends to narrow middle
  var N = 20;
  var profile = [];
  for (var i = 0; i <= N; i++) {
    var t = i / N;  // 0=top, 1=bottom
    var y = -s * 0.85 + t * s * 1.7;
    var hw;
    if (t < 0.15) {
      hw = s * 0.35;  // earpiece
    } else if (t < 0.35) {
      var p = (t - 0.15) / 0.2;
      hw = s * 0.35 * (1 - p) + s * 0.09 * p;  // taper down
    } else if (t < 0.65) {
      hw = s * 0.09;  // handle
    } else if (t < 0.85) {
      var p = (t - 0.65) / 0.2;
      hw = s * 0.09 * (1 - p) + s * 0.35 * p;  // taper up
    } else {
      hw = s * 0.35;  // mouthpiece
    }
    profile.push({y: y, hw: hw});
  }

  ctx.setColor('#000000');
  // Fill as horizontal strips (each is a convex quad)
  for (var i = 0; i < N; i++) {
    var a = profile[i], b = profile[i + 1];
    ctx.fillPolygon([
      rx(-a.hw, a.y), ry(-a.hw, a.y),
      rx(a.hw, a.y), ry(a.hw, a.y),
      rx(b.hw, b.y), ry(b.hw, b.y),
      rx(-b.hw, b.y), ry(-b.hw, b.y)
    ]);
  }
};
