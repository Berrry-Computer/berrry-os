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
  if (lines.length <= maxLines) return lines;
  lines = lines.slice(0, maxLines);
  lines[maxLines - 1] = fit(ctx, lines[maxLines - 1], w);
  return lines;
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
    var x = PAD, y = PAD, w = W - PAD * 2;
    ctx.setFont(FONT.section);
    ctx.fillText(title, x, y);
    y += FONT.section + GAP;

    if (desc) {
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
    var colGap = 8;
    var usableW = w - colGap * (cols.length - 1);
    var colW = [];
    for (var cw = 0; cw < cols.length; cw++) colW.push(Math.floor(usableW * weights[cw] / total));

    var headerH = FONT.small + 10;
    ctx.setFont(FONT.small);
    var cx = x;
    ctx.setColor('#000000');
    ctx.fillRect(x, y, w, RULE);
    y += RULE + 4;
    for (var h = 0; h < cols.length; h++) {
      ctx.fillText(fit(ctx, cols[h].label || cols[h].key || '', colW[h]), cx, y);
      cx += colW[h] + colGap;
    }
    y += headerH;
    ctx.fillRect(x, y - 4, w, RULE);
    y += 6;

    var rowGap = 7;
    var availRows = Math.max(1, rows.length);
    var rowH = Math.floor((H - y - PAD) / availRows) - rowGap;
    rowH = Math.max(54, Math.min(90, rowH));
    var fs = rowH < 62 ? FONT.small : FONT.body;
    var lh = fs + 4;
    var maxLines = Math.max(1, Math.floor((rowH - 8) / lh));

    for (var r = 0; r < rows.length && y < H - PAD; r++) {
      cx = x;
      ctx.setColor('#000000');
      ctx.strokeRect(x, y, w, rowH);
      for (var cc = 0; cc < cols.length; cc++) {
        var key = cols[cc].key;
        var val = rows[r][key];
        var tx = cx + 5, tw = colW[cc] - 10;
        ctx.setFont(fs);
        var lines = cellLines(ctx, val, tw, maxLines);
        for (var l = 0; l < lines.length; l++) ctx.fillText(lines[l], tx, y + 5 + l * lh);
        if (cc > 0) ctx.drawLine(cx - Math.floor(colGap / 2), y, cx - Math.floor(colGap / 2), y + rowH);
        cx += colW[cc] + colGap;
      }
      y += rowH + rowGap;
    }
  }
};
