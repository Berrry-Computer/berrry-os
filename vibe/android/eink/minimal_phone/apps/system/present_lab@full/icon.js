module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var t = Math.max(2, Math.round(Math.min(w, h) * 0.045));
  var pts = [
    [Math.round(w * 0.25), Math.round(h * 0.28)],
    [Math.round(w * 0.76), Math.round(h * 0.36)],
    [Math.round(w * 0.43), Math.round(h * 0.76)]
  ];
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.drawLine(pts[0][0], pts[0][1], pts[1][0], pts[1][1]);
  ctx.drawLine(pts[1][0], pts[1][1], pts[2][0], pts[2][1]);
  ctx.drawLine(pts[2][0], pts[2][1], pts[0][0], pts[0][1]);
  ctx.setLineWidth(1);
  for (var i = 0; i < pts.length; i++) {
    var cw = Math.round(w * 0.28), ch = Math.round(h * 0.18);
    ctx.fillRect(pts[i][0] - Math.round(cw / 2), pts[i][1] - Math.round(ch / 2), cw, ch);
    ctx.setColor('#ffffff');
    ctx.fillRect(pts[i][0] - Math.round(cw / 2) + t,
                 pts[i][1] - Math.round(ch / 2) + t,
                 cw - t * 2, ch - t * 2);
    ctx.setColor('#000000');
  }
};
