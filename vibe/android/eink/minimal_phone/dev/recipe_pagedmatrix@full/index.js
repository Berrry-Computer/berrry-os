// Component: PAGED MATRIX — the process grid divided into pages. The ingredient
// column is frozen on the left; the process columns are windowed across pages so
// each cell can render at a large font. Footer pager flips between windows.
// page = env.params.pg (testbed) else internal swipe state.
module.exports = { render: function (ctx, env) {
  var raw = env.fs.read('recipes/banana-nut-bread.json');
  var r = raw ? JSON.parse(raw) : null;
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r || !r.matrix) { ctx.setFont(FONT.body); ctx.fillText('no data', 0, 0); return; }

  var m = r.matrix, ings = r.ingredients, R = ings.length, cols = m.colw.length;
  var procCols = cols - 1;                              // grid cols after ingredients

  var x = PAD, W2 = W - PAD * 2;
  var ingW = Math.round(W2 * 0.44);
  var avail = W2 - ingW;
  var perPage = Math.max(1, Math.floor(avail / 150));   // process cols shown per page
  var pages = Math.ceil(procCols / perPage);

  var pg = env.params && env.params.pg != null ? (env.params.pg | 0)
         : (env.state.pg != null ? env.state.pg : 0);
  var sw = env.input.swipe;
  if (sw && sw.active) { if (sw.dir === 'left' && pg < pages - 1) pg++; else if (sw.dir === 'right' && pg > 0) pg--; }
  if (env.input.hit === '_page_next' && pg < pages - 1) pg++;
  if (env.input.hit === '_page_prev' && pg > 0) pg--;
  pg = Math.max(0, Math.min(pg, pages - 1));
  env.state.pg = pg;

  // which process columns (absolute idx 1..cols-1) on this page
  var firstProc = 1 + pg * perPage;
  var pageCols = [];
  for (var c = firstProc; c < firstProc + perPage && c < cols; c++) pageCols.push(c);
  var cw = Math.floor(avail / pageCols.length);

  // header
  var y = PAD;
  ctx.setFont(FONT.title); ctx.fillText(r.title || 'Recipe', x, y); y += FONT.title + 2;
  ctx.setFont(15); ctx.fillText('Oven ' + r.oven + '  ·  butter + flour the pan', x, y);
  y += 15 + GAP;
  ctx.setLineWidth(RULE); ctx.fillRect(x, y, W2, RULE); y += RULE + GAP;

  var Fi = 17, LHi = 21, Fc = 16, LHc = 19, pad = 5;
  ctx.setFont(Fi);
  var ingLines = [], rowH = [];
  for (var i = 0; i < R; i++) {
    var it = ings[i], ls = wrapText(ctx, (it.amt ? it.amt + ' ' : '') + it.item, ingW - 10);
    ingLines.push(ls); rowH.push(Math.max(48, ls.length * LHi + 2 * pad));
  }

  function cellsFor(c) {
    var list = (m.cells || []).filter(function (z) { return z.c === c; }).map(function (z) { return { r0: z.r[0], r1: z.r[1], t: z.t }; });
    list.sort(function (a, b) { return a.r0 - b.r0; });
    var full = [], next = 0;
    for (var k = 0; k < list.length; k++) { if (list[k].r0 > next) full.push({ r0: next, r1: list[k].r0 - 1, t: '' }); full.push(list[k]); next = list[k].r1 + 1; }
    if (next < R) full.push({ r0: next, r1: R - 1, t: '' });
    return full;
  }

  var gridTop = y, rowY = [gridTop];
  for (i = 0; i < R; i++) rowY.push(rowY[i] + rowH[i]);
  var gb = rowY[R];
  ctx.setLineWidth(1);
  // borders
  ctx.fillRect(x, gridTop, W2, 1); ctx.fillRect(x, gb, W2, 1);
  ctx.fillRect(x, gridTop, 1, gb - gridTop); ctx.fillRect(x + W2, gridTop, 1, gb - gridTop);
  ctx.fillRect(x + ingW, gridTop, 1, gb - gridTop);            // frozen-column divider
  for (var pcx = 1; pcx < pageCols.length; pcx++) ctx.fillRect(x + ingW + pcx * cw, gridTop, 1, gb - gridTop);

  // ingredient column
  ctx.setFont(Fi);
  for (i = 0; i < R; i++) {
    var ln = ingLines[i], cy = rowY[i], ch = rowH[i], ty = cy + (ch - ln.length * LHi) / 2;
    for (var lj = 0; lj < ln.length; lj++) ctx.fillText(ln[lj], x + 6, ty + lj * LHi);
    if (i < R - 1) ctx.fillRect(x, rowY[i + 1], ingW, 1);
  }
  // process columns for this page
  for (var pc = 0; pc < pageCols.length; pc++) {
    var col = pageCols[pc], colX = x + ingW + pc * cw;
    var cl = cellsFor(col);
    for (var k = 0; k < cl.length; k++) {
      var cell = cl[k], ct = rowY[cell.r0], cb = rowY[cell.r1 + 1], chh = cb - ct;
      if (cell.r1 < R - 1) ctx.fillRect(colX, cb, cw, 1);
      if (cell.t) {
        ctx.setFont(Fc);
        var l2 = wrapText(ctx, cell.t, cw - 8), ty2 = ct + (chh - l2.length * LHc) / 2;
        for (var q = 0; q < l2.length; q++) { var lw = ctx.measureText(l2[q]).width; ctx.fillText(l2[q], colX + (cw - lw) / 2, ty2 + q * LHc); }
      }
    }
  }

  var pagerH = 48;
  drawPageIndicator(ctx, env, pg, pages, PAD, H - GAP - pagerH, W2, pagerH);
}};
