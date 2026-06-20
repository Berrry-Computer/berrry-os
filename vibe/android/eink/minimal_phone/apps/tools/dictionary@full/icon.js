// Dictionary — open book (two fanned pages). Light, clean strokes;
// no "Aa" (that would collide with the FontTest icon).
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));      // standard outline weight
  var thin = Math.max(1, Math.floor(s / 55));   // light interior lines
  var cx = Math.floor(w / 2);
  var pad = Math.floor(s * 0.13);

  ctx.setColor('#000000');

  var spineTop = pad + Math.floor(s * 0.05);
  var spineBot = h - pad - Math.floor(s * 0.10);
  var outTop = pad + Math.floor(s * 0.15);
  var outBot = h - pad;
  var ox = pad;

  // Page outlines (one continuous path per page, standard weight).
  ctx.setLineWidth(t);
  // left page
  ctx.drawLine(ox, outTop, ox, outBot);
  ctx.drawLine(ox, outTop, cx, spineTop);
  ctx.drawLine(ox, outBot, cx, spineBot);
  // right page
  ctx.drawLine(w - ox, outTop, w - ox, outBot);
  ctx.drawLine(w - ox, outTop, cx, spineTop);
  ctx.drawLine(w - ox, outBot, cx, spineBot);
  // spine
  ctx.drawLine(cx, spineTop, cx, spineBot);

  // Two light text lines per page, following the page slope.
  ctx.setLineWidth(thin);
  for (var i = 1; i <= 2; i++) {
    var f = i / 3;
    var yIn = spineTop + (spineBot - spineTop) * f;
    var yOut = outTop + (outBot - outTop) * f;
    var x0 = ox + Math.floor(s * 0.06);
    var x1 = cx - Math.floor(s * 0.06);
    ctx.drawLine(x0, yOut, x1, yIn);
    ctx.drawLine(w - x0, yOut, w - x1, yIn);
  }
};
