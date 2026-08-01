// Design preview: SWIMLANES — process stages as stacked bands, big & legible.
module.exports = { render: function (ctx, env) {
  var raw = env.fs.read('recipes/banana-nut-bread.json');
  var r = raw ? JSON.parse(raw) : null;
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r) { ctx.setFont(FONT.body); ctx.fillText('no data', 0, 0); return; }
  ctx.setFont(11); ctx.fillText('Process bands — most legible', 0, 0);

  var ings = r.ingredients || [], cells = (r.matrix && r.matrix.cells) || [];
  function actOf(row) { for (var i = 0; i < cells.length; i++) if (cells[i].c === 1 && cells[i].r[0] === row && cells[i].r[1] === row) return cells[i].t; return ''; }
  function cellText(c) { for (var i = 0; i < cells.length; i++) if (cells[i].c === c) return cells[i].t; return ''; }

  var bands = [
    { hd: 'MASH UNTIL SMOOTH', rows: [0, 1, 2, 3], perItem: true },
    { hd: 'WHISK (dry)', rows: [4, 5, 6, 7, 8, 9], perItem: false },
    { hd: 'FOLD', sub: 'dry into wet' },
    { hd: 'BAKE', sub: cellText(4) },
    { hd: 'COOL', sub: 'in pan  →  on wire rack' }
  ];

  var y = 20;
  for (var bi = 0; bi < bands.length; bi++) {
    var band = bands[bi];
    // header strip (inverse)
    var hH = 22;
    ctx.setColor('#000000'); ctx.fillRect(0, y, W, hH);
    ctx.setColor('#FFFFFF'); ctx.setFont(15); ctx.fillText(band.hd, 6, y + (hH - 15) / 2);
    ctx.setColor('#000000');
    y += hH + 2;
    if (band.rows) {
      ctx.setFont(14);
      if (band.perItem) {
        for (var k = 0; k < band.rows.length; k++) {
          var it = ings[band.rows[k]], a = actOf(band.rows[k]);
          var line = '• ' + (it.amt ? it.amt + ' ' : '') + it.item + (a ? '  (' + a + ')' : '');
          ctx.fillText(truncateText(ctx, line, W - 8), 4, y); y += 18;
        }
      } else {
        var names = band.rows.map(function (rw) { return ings[rw].item; }).join(', ');
        var ls = wrapText(ctx, names, W - 8);
        for (var j = 0; j < ls.length; j++) { ctx.fillText(ls[j], 4, y); y += 18; }
      }
    } else if (band.sub) {
      ctx.setFont(14); ctx.fillText(band.sub, 8, y); y += 20;
    }
    y += 6;
  }
}};
