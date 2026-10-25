module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 18));
  var by = h / 2 + S * 0.26; // base point of the fan
  ctx.setColor('#000000');
  // Three 90-degree arcs fanning up from the source dot — the classic wifi
  // wedge. Drawn as short thick segments with round joints so nothing is
  // clipped and the ends stay square to the fan.
  function arc(r) {
    var a0 = -Math.PI * 0.75, a1 = -Math.PI * 0.25, n = 12;
    ctx.setLineWidth(t);
    for (var i = 0; i < n; i++) {
      var p = a0 + (a1 - a0) * i / n, q = a0 + (a1 - a0) * (i + 1) / n;
      ctx.drawLine(cx + Math.cos(p) * r, by + Math.sin(p) * r, cx + Math.cos(q) * r, by + Math.sin(q) * r);
      if (i) ctx.fillCircle(cx + Math.cos(p) * r, by + Math.sin(p) * r, t / 2);
    }
  }
  arc(S * 0.22);
  arc(S * 0.38);
  arc(S * 0.54);
  ctx.setLineWidth(1);
  // Source dot
  ctx.fillCircle(cx, by, Math.max(3, Math.floor(t * 1.1)));
};
