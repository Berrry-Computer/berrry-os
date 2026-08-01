// Component: NESTED MATRICES — each sub-mix (whisk / mash) is its own small
// matrix that yields a NAMED intermediate; the final matrix composes just those
// named mixes. So the top matrix has 2 rows (Wet mix, Dry mix) instead of 10 raw
// ingredients, and every matrix stays small enough for a large font.
//   Page 1 OVERVIEW   [Wet mix] + [Dry mix] -> fold -> bake -> cool -> Bread
//   Page 2 WET MIX    bananas/butter/vanilla/eggs -> mash until smooth = Wet mix
//   Page 3 DRY MIX    flour/sugar/... -> whisk = Dry mix
// page = env.params.pg (testbed) else swipe state.
function chip(ctx, label, x, y, fs) {
  ctx.setFont(fs); var w = ctx.measureText(label).width + 20, h = fs + 12;
  ctx.setColor('#000000'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#FFFFFF'); ctx.fillText(label, x + 10, y + 6);
  ctx.setColor('#000000'); return { w: w, h: h };
}
function downArrow(ctx, cx, y, h) {
  ctx.fillPolygon([cx - 10, y, cx + 10, y, cx, y + h]);
}

module.exports = { render: function (ctx, env) {
  var raw = env.fs.read('recipes/banana-nut-bread.json');
  var r = raw ? JSON.parse(raw) : null;
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r || !r.mixes) { ctx.setFont(FONT.body); ctx.fillText('no nested data', 0, 0); return; }

  var mixes = r.mixes, asm = r.assembly || { flow: [], inputs: [] };
  // order: make each sub-mix first, then the final assembly page last.
  var PAGES = []; for (var mi = 0; mi < mixes.length; mi++) PAGES.push(mixes[mi].name);
  PAGES.push('Assemble');
  var n = PAGES.length;
  var pg = env.params && env.params.pg != null ? (env.params.pg | 0)
         : (env.scratch('pg') != null ? env.scratch('pg') : 0);
  var sw = env.input.swipe;
  if (sw && sw.active) { if (sw.dir === 'left' && pg < n - 1) pg++; else if (sw.dir === 'right' && pg > 0) pg--; }
  if (env.input.hit === '_page_next' && pg < n - 1) pg++;
  if (env.input.hit === '_page_prev' && pg > 0) pg--;
  pg = Math.max(0, Math.min(pg, n - 1));
  env.scratch('pg', pg);

  var x = PAD, W2 = W - PAD * 2, y = PAD;
  ctx.setFont(FONT.title); ctx.fillText(r.title || 'Recipe', x, y); y += FONT.title + 2;
  ctx.setFont(15); ctx.fillText(PAGES[pg].toUpperCase() + '  ·  oven ' + r.oven + '  ·  butter + flour the pan', x, y);
  y += 15 + GAP;
  ctx.setLineWidth(RULE); ctx.fillRect(x, y, W2, RULE); y += RULE + GAP;

  if (pg === n - 1) {
    // ── ASSEMBLE: final matrix over the named mixes ──
    var ingW = Math.round(W2 * 0.36);
    var flow = asm.flow, fcount = flow.length;
    var fw = Math.floor((W2 - ingW) / fcount);
    var rows = mixes.length;
    // fill the page: size rows to the available height, then center the block.
    var availB = H - GAP - 48 - GAP;
    var yieldsH = 16 + 16 + GAP + 34 + GAP;
    var rowH = Math.min(190, Math.max(120, Math.floor((availB - y - yieldsH) / rows)));
    var blockH = rows * rowH + yieldsH;
    var gridTop = y + Math.max(0, Math.floor((availB - y - blockH) / 2)), gb = gridTop + rows * rowH;
    ctx.setLineWidth(1);
    ctx.fillRect(x, gridTop, W2, 1); ctx.fillRect(x, gb, W2, 1);
    ctx.fillRect(x, gridTop, 1, gb - gridTop); ctx.fillRect(x + W2, gridTop, 1, gb - gridTop);
    ctx.fillRect(x + ingW, gridTop, 1, gb - gridTop);
    for (var fc = 1; fc < fcount; fc++) ctx.fillRect(x + ingW + fc * fw, gridTop, 1, gb - gridTop);
    // named-mix rows (left col)
    for (var mr = 0; mr < rows; mr++) {
      var mrow = mixes[mr], ry = gridTop + mr * rowH;
      if (mr < rows - 1) ctx.fillRect(x, ry + rowH, ingW, 1);
      ctx.setColor('#000000'); ctx.setFont(28); ctx.fillText(mrow.name, x + 12, ry + rowH / 2 - 26);
      ctx.setFont(17); ctx.fillText('(' + mrow.combine + ')', x + 12, ry + rowH / 2 + 8);
    }
    // flow columns spanning both rows
    for (var f = 0; f < fcount; f++) {
      var cx = x + ingW + f * fw;
      ctx.setFont(19);
      var l2 = wrapText(ctx, flow[f], fw - 8), ty2 = gridTop + ((gb - gridTop) - l2.length * 23) / 2;
      for (var q = 0; q < l2.length; q++) { var lw = ctx.measureText(l2[q]).width; ctx.fillText(l2[q], cx + (fw - lw) / 2, ty2 + q * 23); }
    }
    // yields
    var yy = gb + GAP + 8;
    downArrow(ctx, x + 30, yy, 18); yy += 18 + GAP;
    ctx.setFont(19); ctx.fillText('yields', x, yy + 8);
    chip(ctx, asm.yields || r.title, x + 74, yy - 2, 24);
  } else {
    // ── sub-mix matrix: ingredients [x action] -> combine = name ──
    var mix = mixes[pg], ings = mix.ingredients, R = ings.length;
    var hasAct = false; for (var ha = 0; ha < R; ha++) if (ings[ha].action) hasAct = true;
    var iW = Math.round(W2 * (hasAct ? 0.50 : 0.62)), aW = hasAct ? Math.round(W2 * 0.22) : 0, kW = W2 - iW - aW;
    var Fi = 20, LHi = 24, Fc = 18, pad = 8;
    ctx.setFont(Fi);
    var ingLines = [], rowH2 = [];
    // size rows to help fill the page (min from content, grow toward available)
    var availB2 = H - GAP - 48 - GAP;
    var fillMin = Math.floor((availB2 - y) / R);
    for (var i = 0; i < R; i++) {
      var it = ings[i], ls = wrapText(ctx, (it.amt ? it.amt + ' ' : '') + it.item, iW - 10);
      ingLines.push(ls);
      rowH2.push(Math.min(112, Math.max(ls.length * LHi + 2 * pad, Math.min(fillMin, 96))));
    }
    var gridH2 = 0; for (i = 0; i < R; i++) gridH2 += rowH2[i];
    var gT = y + Math.max(0, Math.floor((availB2 - y - gridH2) / 2)), rowY = [gT];
    for (i = 0; i < R; i++) rowY.push(rowY[i] + rowH2[i]);
    var gB = rowY[R];
    ctx.setLineWidth(1);
    ctx.fillRect(x, gT, W2, 1); ctx.fillRect(x, gB, W2, 1);
    ctx.fillRect(x, gT, 1, gB - gT); ctx.fillRect(x + W2, gT, 1, gB - gT);
    ctx.fillRect(x + iW, gT, 1, gB - gT);
    if (hasAct) ctx.fillRect(x + iW + aW, gT, 1, gB - gT);
    // ingredients + per-row actions
    for (i = 0; i < R; i++) {
      var ln = ingLines[i], cy = rowY[i], ch = rowH2[i];
      ctx.setFont(Fi);
      var ty = cy + (ch - ln.length * LHi) / 2;
      for (var lj = 0; lj < ln.length; lj++) ctx.fillText(ln[lj], x + 6, ty + lj * LHi);
      if (i < R - 1) { ctx.fillRect(x, rowY[i + 1], iW, 1); if (hasAct) ctx.fillRect(x + iW, rowY[i + 1], aW, 1); }
      var act = ings[i].action;
      if (hasAct && act) { ctx.setFont(Fc); var al = wrapText(ctx, act, aW - 8), aty = cy + (ch - al.length * 21) / 2;
        for (var a = 0; a < al.length; a++) { var aw = ctx.measureText(al[a]).width; ctx.fillText(al[a], x + iW + (aW - aw) / 2, aty + a * 21); } }
    }
    // combine cell (merged) -> name
    var kx = x + iW + aW, kh = gB - gT;
    ctx.setFont(20);
    var cl = wrapText(ctx, mix.combine, kW - 10), cty = gT + kh / 2 - (cl.length * 24 + 52) / 2;
    for (var c = 0; c < cl.length; c++) { var cw = ctx.measureText(cl[c]).width; ctx.fillText(cl[c], kx + (kW - cw) / 2, cty + c * 24); }
    var ay = cty + cl.length * 24 + 8;
    downArrow(ctx, kx + kW / 2, ay, 16);
    chip(ctx, '= ' + mix.name, kx + 8, ay + 22, 20);
  }

  var pagerH = 48;
  drawPageIndicator(ctx, env, pg, n, PAD, H - GAP - pagerH, W2, pagerH);
}};
