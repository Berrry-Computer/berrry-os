// Dictionary — open book (text lines on two fanned pages).
// "Aa" was dropped to avoid colliding with the FontTest icon.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 22));
  var cx = Math.floor(w / 2);
  var pad = Math.floor(s * 0.12);

  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // Page geometry: spine in the middle, outer edges droop, giving the
  // classic open-book fan. Inner (spine) y's peak high; outer y's sit lower.
  var ox = pad;                       // outer x (left page)
  var spineTop = pad + Math.floor(s * 0.04);
  var spineBot = h - pad - Math.floor(s * 0.10);
  var outTop = pad + Math.floor(s * 0.14);
  var outBot = h - pad;

  // Left page outline
  ctx.drawLine(ox, outTop, cx, spineTop);   // top edge
  ctx.drawLine(ox, outBot, cx, spineBot);   // bottom edge
  ctx.drawLine(ox, outTop, ox, outBot);     // outer edge
  // Right page outline (mirror)
  ctx.drawLine(w - ox, outTop, cx, spineTop);
  ctx.drawLine(w - ox, outBot, cx, spineBot);
  ctx.drawLine(w - ox, outTop, w - ox, outBot);
  // Spine
  ctx.drawLine(cx, spineTop, cx, spineBot);

  // Text lines on each page (thin), following the page slope.
  ctx.setLineWidth(Math.max(1, Math.floor(t * 0.45)));
  var lines = 3;
  for (var i = 1; i <= lines; i++) {
    var f = i / (lines + 1);
    // Left page: from near spine to near outer edge at vertical fraction f.
    var lyIn = spineTop + (spineBot - spineTop) * f;
    var lyOut = outTop + (outBot - outTop) * f;
    var x0 = ox + Math.floor(s * 0.05);
    var x1 = cx - Math.floor(s * 0.05);
    ctx.drawLine(x0, lyOut + Math.floor(t * 0.6), x1, lyIn + Math.floor(t * 0.6));
    // Right page (mirror)
    ctx.drawLine(w - x0, lyOut + Math.floor(t * 0.6), w - x1, lyIn + Math.floor(t * 0.6));
  }
};
