module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = w / 2, cy = h / 2;

  ctx.setColor('#000000');

  // Two rows of letter tiles, CAT over CAR: one letter changes per step of
  // the chain. The changed tile is filled so the step reads at a glance.
  var tile = Math.floor(s * 0.25);
  var gap = Math.max(2, Math.floor(s * 0.03));
  var totalW = tile * 3 + gap * 2;
  var x0 = Math.floor(cx - totalW / 2);
  var y0 = Math.floor(cy - tile - gap);

  var rows = [['C', 'A', 'T'], ['C', 'A', 'R']];
  ctx.setLineWidth(t);
  ctx.setFont(Math.floor(tile * 0.62));
  for (var r = 0; r < 2; r++) {
    for (var i = 0; i < 3; i++) {
      var x = x0 + i * (tile + gap), y = y0 + r * (tile + gap * 2);
      if (r === 1 && i === 2) {
        ctx.fillRect(x, y, tile, tile);
        ctx.setColor('#FFFFFF');
      } else {
        ctx.strokeRect(x, y, tile, tile);
      }
      var m = ctx.measureText(rows[r][i]);
      ctx.fillText(rows[r][i], x + Math.floor((tile - m.width) / 2), y + Math.floor((tile - Math.floor(tile * 0.62)) / 2));
      ctx.setColor('#000000');
    }
  }
  ctx.setLineWidth(1);
};
