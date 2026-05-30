module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var s = Math.min(W, H);
  var t = Math.max(2, Math.floor(s / 28));

  // 4 cols × 3 rows — bigger cells than 5×3, so the filled/empty contrast
  // reads at icon size. Pattern shows a habit-tracker streak: most days
  // completed (filled), a couple of misses (empty).
  var cols = 4, rows = 3;
  var cell = Math.floor(s * 0.16);
  var gap = Math.max(3, Math.floor(s * 0.035));
  var gridW = cols * cell + (cols - 1) * gap;
  var gridH = rows * cell + (rows - 1) * gap;
  var x0 = Math.floor((W - gridW) / 2);
  var y0 = Math.floor((H - gridH) / 2);

  // 1 = filled (done), 0 = empty (skipped/upcoming)
  var pat = [
    [1, 1, 0, 1],
    [1, 1, 1, 1],
    [1, 0, 1, 1]
  ];

  ctx.setColor('#000000');
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var x = x0 + c * (cell + gap);
      var y = y0 + r * (cell + gap);
      if (pat[r][c]) {
        ctx.fillRect(x, y, cell, cell);
      } else {
        // Outline only — draw thick border by stacking strokeRects
        for (var i = 0; i < t; i++) {
          ctx.strokeRect(x + i, y + i, cell - i * 2, cell - i * 2);
        }
      }
    }
  }
};
