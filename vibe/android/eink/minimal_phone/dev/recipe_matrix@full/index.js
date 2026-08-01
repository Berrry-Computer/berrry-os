// Design preview: MATRIX — the spreadsheet grid, faithful to the source photo.
function load() {
  var raw = typeof VIBE_DATA !== 'undefined' && envFsRead('recipes/banana-nut-bread.json');
  return raw ? JSON.parse(raw) : null;
}
var _env;
function envFsRead(p) { return _env.fs.read(p); }

module.exports = { render: function (ctx, env) {
  _env = env;
  var r = load(); var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r || !r.matrix) { ctx.setFont(FONT.body); ctx.fillText('no data', 0, 0); return; }
  ctx.setFont(11); ctx.fillText('Spreadsheet grid — exactly the photo', 0, 0);
  var top = 18;
  var m = r.matrix, ings = r.ingredients, R = ings.length, cols = m.colw.length;
  var sum = 0, i; for (i = 0; i < cols; i++) sum += m.colw[i];
  var colX = [0], colW = [], acc = 0;
  for (i = 0; i < cols; i++) colW[i] = Math.round(m.colw[i] * W / sum);
  for (i = 0; i < cols; i++) { colX[i] = acc; acc += colW[i]; }
  colX[cols] = W; colW[cols - 1] = W - colX[cols - 1];
  var Fi = 12, LHi = 14, Fc = 11, LHc = 12, pad = 3;
  ctx.setFont(Fi);
  var ingLines = [], rowH = [];
  for (i = 0; i < R; i++) {
    var it = ings[i], ls = wrapText(ctx, (it.amt ? it.amt + ' ' : '') + it.item, colW[0] - 4);
    ingLines.push(ls); rowH.push(Math.max(19, ls.length * LHi + 2 * pad));
  }
  var bH = 16, bannerN = (m.banner || []).length;
  function cellsFor(c) {
    if (c === 0) { var a = []; for (var j = 0; j < R; j++) a.push({ r0: j, r1: j, ing: j }); return a; }
    var list = (m.cells || []).filter(function (x) { return x.c === c; }).map(function (x) { return { r0: x.r[0], r1: x.r[1], t: x.t }; });
    list.sort(function (a, b) { return a.r0 - b.r0; });
    var full = [], next = 0;
    for (var k = 0; k < list.length; k++) { if (list[k].r0 > next) full.push({ r0: next, r1: list[k].r0 - 1, t: '' }); full.push(list[k]); next = list[k].r1 + 1; }
    if (next < R) full.push({ r0: next, r1: R - 1, t: '' });
    return full;
  }
  ctx.setLineWidth(1);
  var by = top;
  for (var b = 0; b < bannerN; b++) { ctx.setFont(11); var t = m.banner[b], tw = ctx.measureText(t).width; ctx.fillText(t, (W - tw) / 2, by + 2); ctx.fillRect(0, by + bH, W, 1); by += bH; }
  var gridTop = by, rowY = [gridTop];
  for (i = 0; i < R; i++) rowY.push(rowY[i] + rowH[i]);
  var gb = rowY[R];
  ctx.fillRect(0, top, W, 1); ctx.fillRect(0, gb, W, 1); ctx.fillRect(0, top, 1, gb - top); ctx.fillRect(W - 1, top, 1, gb - top);
  for (var c = 1; c < cols; c++) ctx.fillRect(colX[c], gridTop, 1, gb - gridTop);
  for (var cc = 0; cc < cols; cc++) {
    var cl = cellsFor(cc), cx = colX[cc], cw = colW[cc];
    for (var k = 0; k < cl.length; k++) {
      var cell = cl[k], ct = rowY[cell.r0], cb = rowY[cell.r1 + 1], chh = cb - ct;
      if (cell.r1 < R - 1) ctx.fillRect(cx, cb, cw, 1);
      if (cc === 0) { ctx.setFont(Fi); var ln = ingLines[cell.ing], ty = ct + (chh - ln.length * LHi) / 2; for (var li = 0; li < ln.length; li++) ctx.fillText(ln[li], cx + 3, ty + li * LHi); }
      else if (cell.t) { ctx.setFont(Fc); var l2 = wrapText(ctx, cell.t, cw - 4), ty2 = ct + (chh - l2.length * LHc) / 2; for (var lj = 0; lj < l2.length; lj++) { var lw = ctx.measureText(l2[lj]).width; ctx.fillText(l2[lj], cx + (cw - lw) / 2, ty2 + lj * LHc); } }
    }
  }
}};
