module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 25));
  var by = h / 2 + S * 0.26; // base point of the fan
  ctx.setColor('#000000');
  // Three 90-degree arcs fanning up from the source dot — the classic wifi
  // wedge. Each is one band polygon (outer edge out, inner edge back), so
  // there are no segment joints and the ends stay square.
  function arc(r) {
    var a0 = -Math.PI * 0.75, a1 = -Math.PI * 0.25, n = 24, pts = [];
    var ro = r + t / 2, ri = r - t / 2;
    for (var i = 0; i <= n; i++) {
      var a = a0 + (a1 - a0) * i / n;
      pts.push(cx + Math.cos(a) * ro, by + Math.sin(a) * ro);
    }
    for (var j = n; j >= 0; j--) {
      var b = a0 + (a1 - a0) * j / n;
      pts.push(cx + Math.cos(b) * ri, by + Math.sin(b) * ri);
    }
    ctx.fillPolygon(pts);
  }
  arc(S * 0.22);
  arc(S * 0.38);
  arc(S * 0.54);
  // Source dot
  ctx.fillCircle(cx, by, Math.max(3, Math.floor(t * 1.1)));
};
