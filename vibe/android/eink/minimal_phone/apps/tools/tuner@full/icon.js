// Tuner — needle gauge / VU meter dial (the classic guitar-tuner display):
// a half-circle dial with tick marks and a needle pointing up to "in tune".
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2);

  ctx.setColor('#000000');

  var R = s * 0.40;
  var oy = h / 2 + s * 0.24;            // needle pivot, low-center
  var a0 = 35, a1 = 145;                // arc span (degrees, CCW from +x)
  var rad = Math.PI / 180;
  function px(a, r) { return cx + r * Math.cos(a * rad); }
  function py(a, r) { return oy - r * Math.sin(a * rad); }

  // Dial arc.
  ctx.setLineWidth(t);
  var N = 28, prevX = px(a0, R), prevY = py(a0, R);
  for (var i = 1; i <= N; i++) {
    var a = a0 + (a1 - a0) * (i / N);
    var nx = px(a, R), ny = py(a, R);
    ctx.drawLine(prevX, prevY, nx, ny);
    prevX = nx; prevY = ny;
  }

  // Tick marks; the center one (in-tune) is longer.
  var ticks = [45, 70, 90, 110, 135];
  for (var k = 0; k < ticks.length; k++) {
    var ta = ticks[k];
    var center = (ta === 90);
    var inner = R - (center ? s * 0.16 : s * 0.10);
    ctx.setLineWidth(center ? t : Math.max(1, Math.floor(t * 0.7)));
    ctx.drawLine(px(ta, inner), py(ta, inner), px(ta, R), py(ta, R));
  }

  // Needle, tilted off-center so it reads as a live meter needle (not the
  // center tick) + pivot hub.
  var na = 78;
  ctx.setLineWidth(t);
  ctx.drawLine(cx, oy, px(na, R - s * 0.06), py(na, R - s * 0.06));
  ctx.fillCircle(cx, Math.round(oy), Math.max(2, Math.floor(t * 1.4)));
};
