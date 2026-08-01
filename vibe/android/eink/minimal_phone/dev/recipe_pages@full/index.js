// Demo: BIG PAGES — one recipe spread over several pages so every page can use
// a large font. Pages: 0 Ingredients | 1 Process | 2 Method A | 3 Method B.
// Renders one page; page = env.params.pg (for testbed) else internal swipe state.
module.exports = { render: function (ctx, env) {
  var raw = env.fs.read('recipes/banana-nut-bread.json');
  var r = raw ? JSON.parse(raw) : null;
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r) { ctx.setFont(FONT.body); ctx.fillText('no data', 0, 0); return; }

  var steps = r.steps || [], ings = r.ingredients || [], cells = (r.matrix && r.matrix.cells) || [];
  var half = Math.ceil(steps.length / 2);
  var PAGES = ['Ingredients', 'Process', 'Method 1-' + half, 'Method ' + (half + 1) + '-' + steps.length];
  var n = PAGES.length;

  var pg = env.params && env.params.pg != null ? (env.params.pg | 0)
         : (env.state.pg != null ? env.state.pg : 0);
  var sw = env.input.swipe;
  if (sw && sw.active) { if (sw.dir === 'left' && pg < n - 1) pg++; else if (sw.dir === 'right' && pg > 0) pg--; }
  if (env.input.hit === '_page_next' && pg < n - 1) pg++;
  if (env.input.hit === '_page_prev' && pg > 0) pg--;
  pg = Math.max(0, Math.min(pg, n - 1));
  env.state.pg = pg;

  var x = PAD, W2 = W - PAD * 2, y = PAD;
  // Header: recipe + page name
  ctx.setFont(FONT.title); ctx.fillText(r.title || 'Recipe', x, y); y += FONT.title + 2;
  ctx.setFont(16); ctx.fillText(PAGES[pg].toUpperCase() + '   ·   ' + r.servings, x, y); y += 18 + GAP;
  ctx.setLineWidth(RULE); ctx.fillRect(x, y, W2, RULE); y += RULE + GAP + 4;

  function actOf(row) { for (var i = 0; i < cells.length; i++) if (cells[i].c === 1 && cells[i].r[0] === row && cells[i].r[1] === row) return cells[i].t; return ''; }
  function cellText(c) { for (var i = 0; i < cells.length; i++) if (cells[i].c === c) return cells[i].t; return ''; }

  if (pg === 0) {
    ctx.setFont(22);
    for (var i = 0; i < ings.length; i++) {
      var it = ings[i];
      ctx.setFont(18); ctx.fillText(truncateText(ctx, it.amt || '', 190), x, y);
      ctx.setFont(22); ctx.fillText(truncateText(ctx, it.item, W2 - 210), x + 200, y);
      y += 30;
    }
  } else if (pg === 1) {
    var bands = [
      { hd: 'MASH UNTIL SMOOTH', rows: [0, 1, 2, 3] },
      { hd: 'WHISK  (dry)', rows: [4, 5, 6, 7, 8, 9] },
      { hd: 'FOLD', sub: 'dry into wet' },
      { hd: 'BAKE', sub: cellText(4) },
      { hd: 'COOL', sub: 'in pan  →  on wire rack' }
    ];
    for (var b = 0; b < bands.length; b++) {
      var band = bands[b], hH = 30;
      ctx.setColor('#000000'); ctx.fillRect(x, y, W2, hH);
      ctx.setColor('#FFFFFF'); ctx.setFont(19); ctx.fillText(band.hd, x + 8, y + (hH - 19) / 2);
      ctx.setColor('#000000'); y += hH + 4;
      ctx.setFont(18);
      if (band.rows) {
        for (var k = 0; k < band.rows.length; k++) {
          var rw = band.rows[k], a = actOf(rw);
          var line = '• ' + ings[rw].item + (a ? '  (' + a + ')' : '');
          ctx.fillText(truncateText(ctx, line, W2 - 8), x + 4, y); y += 22;
        }
      } else if (band.sub) { ctx.fillText(band.sub, x + 8, y); y += 24; }
      y += 8;
    }
  } else {
    var start = (pg === 2) ? 0 : half, end = (pg === 2) ? half : steps.length;
    ctx.setFont(26);
    for (var s = start; s < end; s++) {
      var ls = wrapText(ctx, steps[s], W2 - 40);
      ctx.setFont(26); ctx.fillText((s + 1) + '.', x, y);
      for (var j = 0; j < ls.length; j++) { ctx.fillText(ls[j], x + 40, y + j * 32); }
      y += ls.length * 32 + 20;
    }
  }

  // footer pager
  var pagerH = 48;
  drawPageIndicator(ctx, env, pg, n, PAD, H - GAP - pagerH, W2, pagerH);
}};
