// Reload marker 6: data-backed table pages should refresh after data edits.
function loadTable(env, p) {
  if (p.path && env.fs && env.fs.read) {
    var raw = env.fs.read(p.path);
    if (raw) {
      try { return JSON.parse(raw); } catch (e) {}
    }
  }
  return p || {};
}

function fit(ctx, text, w) {
  text = String(text == null ? '' : text);
  if (ctx.measureText(text).width <= w) return text;
  var ell = '...';
  var out = text;
  while (out.length > 1 && ctx.measureText(out + ell).width > w) out = out.slice(0, -1);
  return out + ell;
}

function cellLines(ctx, text, w, maxLines) {
  var lines = wrapText(ctx, String(text == null ? '' : text), w);
  if (!maxLines) return lines;
  if (lines.length <= maxLines) return lines;
  lines = lines.slice(0, maxLines);
  lines[maxLines - 1] = fit(ctx, lines[maxLines - 1], w);
  return lines;
}

function measureRows(ctx, rows, cols, colW, fs, maxLines) {
  ctx.setFont(fs);
  var lh = fs + 2, measured = [], total = 0;
  for (var r = 0; r < rows.length; r++) {
    var row = { cells: [], h: 0 };
    for (var c = 0; c < cols.length; c++) {
      var key = cols[c].key;
      var lines = cellLines(ctx, rows[r][key], colW[c] - 10, maxLines);
      row.cells.push(lines);
      if (lines.length > row.h) row.h = lines.length;
    }
    row.h = Math.max(fs + 10, row.h * lh + 8);
    measured.push(row);
    total += row.h;
  }
  return { rows: measured, total: total, lh: lh };
}

module.exports = {
  name: 'view.table',
  params: {},

  render: function(ctx, env) {
    var data = loadTable(env, env.params || {});
    var cols = data.columns || [];
    var rows = data.rows || [];
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var title = data.title || 'Table';
    var desc = data.text || data.description || '';
    var compact = rows.length >= 5 || cols.length >= 3;
    var x = PAD, y = compact ? Math.max(4, Math.floor(PAD / 2)) : PAD, w = W - PAD * 2;
    var titleFs = compact ? FONT.body : FONT.title;
    ctx.setFont(titleFs, 'bold');
    ctx.fillText(title, x, y);
    y += titleFs + (compact ? 3 : GAP);

    if (desc && !compact) {
      ctx.setFont(FONT.small);
      var dl = wrapText(ctx, desc, w);
      var maxDesc = Math.min(2, dl.length);
      for (var d = 0; d < maxDesc; d++) ctx.fillText(dl[d], x, y + d * (FONT.small + 3));
      y += maxDesc * (FONT.small + 3) + GAP;
    }

    if (!cols.length || !rows.length) {
      ctx.setFont(FONT.body);
      ctx.fillText('No table data.', x, y);
      return;
    }

    var weights = [], total = 0;
    for (var c = 0; c < cols.length; c++) {
      var wt = cols[c].weight || 1;
      weights.push(wt);
      total += wt;
    }
    var colGap = compact ? 4 : 8;
    var usableW = w - colGap * (cols.length - 1);
    var colW = [];
    for (var cw = 0; cw < cols.length; cw++) colW.push(Math.floor(usableW * weights[cw] / total));

    var headerFs = Math.max(9, compact ? FONT.small - 2 : FONT.small);
    var headerH = headerFs + (compact ? 4 : 10);
    ctx.setFont(headerFs, 'bold');
    var cx = x;
    ctx.setColor('#000000');
    ctx.fillRect(x, y, w, RULE);
    y += RULE + (compact ? 2 : 4);
    for (var h = 0; h < cols.length; h++) {
      ctx.fillText(fit(ctx, cols[h].label || cols[h].key || '', colW[h]), cx, y);
      cx += colW[h] + colGap;
    }
    y += headerH;
    ctx.fillRect(x, y - 4, w, RULE);
    y += compact ? 3 : 6;

    var rowGap = compact ? 3 : 6;
    var availH = Math.max(1, H - y - PAD - rowGap * Math.max(0, rows.length - 1));
    var fs = Math.max(9, compact ? FONT.small - 2 : FONT.small);
    var measured = measureRows(ctx, rows, cols, colW, fs, 0);
    if (measured.total > availH) {
      fs = Math.max(8, fs - 1);
      measured = measureRows(ctx, rows, cols, colW, fs, 0);
    }
    if (measured.total > availH) {
      fs = Math.max(7, fs - 1);
      measured = measureRows(ctx, rows, cols, colW, fs, 0);
    }
    var lh = measured.lh;

    for (var r = 0; r < rows.length && y < H - PAD; r++) {
      cx = x;
      var rowH = measured.rows[r].h;
      ctx.setColor('#000000');
      ctx.strokeRect(x, y, w, rowH);
      for (var cc = 0; cc < cols.length; cc++) {
        var tx = cx + 3, tw = colW[cc] - 6;
        ctx.setFont(fs);
        var lines = measured.rows[r].cells[cc];
        for (var l = 0; l < lines.length; l++) ctx.fillText(lines[l], tx, y + 5 + l * lh);
        if (cc > 0) ctx.drawLine(cx - Math.floor(colGap / 2), y, cx - Math.floor(colGap / 2), y + rowH);
        cx += colW[cc] + colGap;
      }
      y += rowH + rowGap;
    }
  }
};
