// Tuner — tuning fork over a small needle gauge.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 20));
  var cx = Math.floor(w / 2);
  ctx.setColor('#000000');

  // Fork: two long tines, a narrow gap, a yoke and a short stem.
  var tineLen = Math.floor(s * 0.46);
  var tineGap = Math.floor(s * 0.16);
  var tineTop = Math.floor((h - s) / 2) + Math.floor(s * 0.06);
  var yokeY = tineTop + tineLen;
  var stemLen = Math.floor(s * 0.16);

  ctx.fillRect(cx - tineGap - t, tineTop, t, tineLen);          // left tine
  ctx.fillRect(cx + tineGap, tineTop, t, tineLen);             // right tine
  ctx.fillRect(cx - tineGap - t, yokeY - t, tineGap * 2 + t * 2, t); // yoke
  ctx.fillRect(cx - Math.floor(t / 2), yokeY, t, stemLen);     // stem

  // Needle gauge below: a flat dial with a tick row and a leaning needle.
  var gy = yokeY + stemLen + Math.floor(s * 0.04);
  var gw = Math.floor(s * 0.60);
  var gx = cx - Math.floor(gw / 2);
  ctx.setLineWidth(Math.max(2, Math.floor(t * 0.7)));
  ctx.drawLine(gx, gy, gx + gw, gy);                            // baseline
  // ticks
  ctx.setLineWidth(Math.max(1, Math.floor(t * 0.5)));
  for (var i = 0; i <= 4; i++) {
    var tx = Math.round(gx + (gw * i) / 4);
    var tl = (i === 2) ? Math.floor(s * 0.07) : Math.floor(s * 0.04);
    ctx.drawLine(tx, gy, tx, gy - tl);
  }
  // needle leaning slightly off-center (sharp/flat hint)
  ctx.setLineWidth(Math.max(2, Math.floor(t * 0.8)));
  ctx.drawLine(cx, gy, cx + Math.floor(s * 0.10), gy - Math.floor(s * 0.14));
};
