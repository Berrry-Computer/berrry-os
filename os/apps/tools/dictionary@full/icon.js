// Dictionary — open book (two fanned pages). Light, clean strokes;
// no "Aa" (that would collide with the FontTest icon).
// Page edges and text lines share one clean 1:4 slope on whole pixels, so the
// fan steps evenly on a 1-bit panel and the two pages mirror exactly.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));      // standard outline weight
  var thin = t;                                 // interior lines: same weight (1px vanishes on e-ink)
  var cx = Math.floor(w / 2);
  var pad = Math.floor(s * 0.13);

  ctx.setColor('#000000');

  var half = Math.floor((cx - pad) / 4) * 4;    // page width, a multiple of 4
  var rise = half / 4;                          // 1:4 fan
  var ox = cx - half, rx = cx + half;
  var spineTop = pad + Math.floor(s * 0.05);
  var outTop = spineTop + rise;
  var outBot = h - pad;
  var spineBot = outBot - rise;

  // Page outlines (one continuous path per page, standard weight).
  ctx.setLineWidth(t);
  // left page
  ctx.drawLine(ox, outTop, ox, outBot);
  ctx.drawLine(ox, outTop, cx, spineTop);
  ctx.drawLine(ox, outBot, cx, spineBot);
  // right page
  ctx.drawLine(rx, outTop, rx, outBot);
  ctx.drawLine(rx, outTop, cx, spineTop);
  ctx.drawLine(rx, outBot, cx, spineBot);
  // spine
  ctx.drawLine(cx, spineTop, cx, spineBot);

  // Two light text lines per page, parallel to the page edges.
  ctx.setLineWidth(thin);
  var g = Math.max(2, 2 * Math.round(s * 0.03));  // even inset keeps the run a multiple of 4
  var run = half - 2 * g;
  // Mirror about the outline's stroke axis; a line of the other parity sits
  // half a pixel off it, hence the (thin % 2) correction.
  var m = 2 * cx + (t % 2) - (thin % 2);
  for (var i = 1; i <= 2; i++) {
    var yOut = outTop + Math.round((outBot - outTop) * i / 3) - g / 2;
    var x0 = ox + g, x1 = cx - g;
    ctx.drawLine(x0, yOut, x1, yOut - run / 4);
    ctx.drawLine(m - x0, yOut, m - x1, yOut - run / 4);
  }
  ctx.setLineWidth(1);
};
