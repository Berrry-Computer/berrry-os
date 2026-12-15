// Three QR corners and an outbound arrow distinguish sharing from scanning.
module.exports = function(ctx, env) {
  var size = Math.min(env.w, env.h);
  var u = Math.max(1, Math.round(size * 0.68 / 14));
  var x = Math.round(env.w / 2 - 7 * u), y = Math.round(env.h / 2 - 7 * u);
  function finder(col, row) {
    for (var i = 0; i < 3; i++) {
      ctx.setColor(i === 1 ? THEME.bg : THEME.ink);
      ctx.fillRect(x + (col + i) * u, y + (row + i) * u, (6 - 2*i) * u, (6 - 2*i) * u);
    }
  }
  finder(0, 0);
  finder(0, 8);
  finder(8, 8);
  var arrow = [8,0, 14,0, 14,6, 12,6, 12,3.4, 8.4,7, 7,5.6, 10.6,2, 8,2];
  ctx.fillPolygon(arrow.map(function(v, i) { return (i % 2 ? y : x) + v * u; }));
};
