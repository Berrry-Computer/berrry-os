// Component: PAGED MATRIX (hybrid) — split the process grid where it naturally
// divides, without repeating the ingredient list:
//   Page 1  PREP   ingredient x action grid -> the group mixtures (this is the
//                  only part that varies per ingredient, so ingredients live here)
//   Page 2  FLOW   the batch-wide steps (fold -> bake -> cool) as big cards; no
//                  ingredient column, because these apply to the whole batch.
// A process column is "flow" when its single cell spans every row; everything
// else is per-ingredient prep. page = env.params.pg (testbed) else swipe state.
module.exports = { render: function (ctx, env) {
  var raw = env.fs.read('recipes/banana-nut-bread.json');
  var r = raw ? JSON.parse(raw) : null;
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r || !r.matrix) { ctx.setFont(FONT.body); ctx.fillText('no data', 0, 0); return; }

  var m = r.matrix, ings = r.ingredients, R = ings.length, cols = m.colw.length;

  function cellsFor(c) {
    var list = (m.cells || []).filter(function (z) { return z.c === c; }).map(function (z) { return { r0: z.r[0], r1: z.r[1], t: z.t }; });
    list.sort(function (a, b) { return a.r0 - b.r0; });
    var full = [], next = 0;
    for (var k = 0; k < list.length; k++) { if (list[k].r0 > next) full.push({ r0: next, r1: list[k].r0 - 1, t: '' }); full.push(list[k]); next = list[k].r1 + 1; }
    if (next < R) full.push({ r0: next, r1: R - 1, t: '' });
    return full;
  }
  // classify process columns
  var prepCols = [], flowCells = [];
  for (var c = 1; c < cols; c++) {
    var cl = cellsFor(c);
    var single = cl.filter(function (z) { return z.t; });
    if (single.length === 1 && single[0].r0 === 0 && single[0].r1 === R - 1) flowCells.push(single[0].t);
    else prepCols.push(c);
  }

  var PAGES = ['Prep', 'Bake & cool'];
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
  ctx.setFont(FONT.title); ctx.fillText(r.title || 'Recipe', x, y); y += FONT.title + 2;
  ctx.setFont(15); ctx.fillText(PAGES[pg].toUpperCase() + '  ·  oven ' + r.oven + '  ·  butter + flour the pan', x, y);
  y += 15 + GAP;
  ctx.setLineWidth(RULE); ctx.fillRect(x, y, W2, RULE); y += RULE + GAP;

  if (pg === 0) {
    // ── ingredient x action grid ──
    var ingW = Math.round(W2 * 0.46);
    var avail = W2 - ingW;
    // column widths from the recipe's own weights
    var wsum = 0, i; for (i = 0; i < prepCols.length; i++) wsum += m.colw[prepCols[i]];
    var colW = prepCols.map(function (pcCol) { return Math.max(96, Math.round(m.colw[pcCol] / wsum * avail)); });
    var Fi = 17, LHi = 21, Fc = 16, LHc = 19, pad = 5;
    ctx.setFont(Fi);
    var ingLines = [], rowH = [];
    for (i = 0; i < R; i++) {
      var it = ings[i], ls = wrapText(ctx, (it.amt ? it.amt + ' ' : '') + it.item, ingW - 10);
      ingLines.push(ls); rowH.push(Math.max(48, ls.length * LHi + 2 * pad));
    }
    var gridTop = y, rowY = [gridTop];
    for (i = 0; i < R; i++) rowY.push(rowY[i] + rowH[i]);
    var gb = rowY[R];
    ctx.setLineWidth(1);
    ctx.fillRect(x, gridTop, W2, 1); ctx.fillRect(x, gb, W2, 1);
    ctx.fillRect(x, gridTop, 1, gb - gridTop); ctx.fillRect(x + W2, gridTop, 1, gb - gridTop);
    ctx.fillRect(x + ingW, gridTop, 1, gb - gridTop);
    var acc = x + ingW;
    for (i = 0; i < colW.length - 1; i++) { acc += colW[i]; ctx.fillRect(acc, gridTop, 1, gb - gridTop); }
    // ingredients
    ctx.setFont(Fi);
    for (i = 0; i < R; i++) {
      var ln = ingLines[i], cy = rowY[i], ch = rowH[i], ty = cy + (ch - ln.length * LHi) / 2;
      for (var lj = 0; lj < ln.length; lj++) ctx.fillText(ln[lj], x + 6, ty + lj * LHi);
      if (i < R - 1) ctx.fillRect(x, rowY[i + 1], ingW, 1);
    }
    // prep columns
    var colX = x + ingW;
    for (var pc = 0; pc < prepCols.length; pc++) {
      var cw = colW[pc], cells = cellsFor(prepCols[pc]);
      for (var k = 0; k < cells.length; k++) {
        var cell = cells[k], ct = rowY[cell.r0], cb = rowY[cell.r1 + 1], chh = cb - ct;
        if (cell.r1 < R - 1) ctx.fillRect(colX, cb, cw, 1);
        if (cell.t) {
          ctx.setFont(Fc);
          var l2 = wrapText(ctx, cell.t, cw - 8), ty2 = ct + (chh - l2.length * LHc) / 2;
          for (var q = 0; q < l2.length; q++) { var lw = ctx.measureText(l2[q]).width; ctx.fillText(l2[q], colX + (cw - lw) / 2, ty2 + q * LHc); }
        }
      }
      colX += cw;
    }
  } else {
    // ── batch-wide flow: big cards with down-arrows ──
    var cardH = 92, gap = 34, cy2 = y + 6;
    for (var f = 0; f < flowCells.length; f++) {
      var txt = flowCells[f];
      var sp = txt.indexOf(' ');
      var title = (sp < 0 ? txt : txt.slice(0, sp)).toUpperCase();
      var detail = sp < 0 ? '' : txt.slice(sp + 1);
      // card
      ctx.setLineWidth(RULE); ctx.strokeRect(x, cy2, W2, cardH);
      // number badge
      ctx.setColor('#000000'); ctx.fillRect(x, cy2, 56, cardH);
      ctx.setColor('#FFFFFF'); ctx.setFont(30); ctx.fillText(String(f + 1), x + 20, cy2 + (cardH - 30) / 2);
      ctx.setColor('#000000');
      ctx.setFont(26); ctx.fillText(title, x + 74, cy2 + 16);
      if (detail) { ctx.setFont(18); var dl = wrapText(ctx, detail, W2 - 90); for (var d = 0; d < dl.length; d++) ctx.fillText(dl[d], x + 74, cy2 + 52 + d * 21); }
      cy2 += cardH;
      if (f < flowCells.length - 1) {
        // down arrow
        var ax = x + 28;
        ctx.fillPolygon([ax - 9, cy2 + 6, ax + 9, cy2 + 6, ax, cy2 + gap - 6]);
        cy2 += gap;
      }
    }
  }

  var pagerH = 48;
  drawPageIndicator(ctx, env, pg, n, PAD, H - GAP - pagerH, W2, pagerH);
}};
