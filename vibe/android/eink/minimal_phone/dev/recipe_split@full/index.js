// Design preview: SPLIT — ingredients and method side-by-side, roomy fonts.
module.exports = { render: function (ctx, env) {
  var raw = env.fs.read('recipes/banana-nut-bread.json');
  var r = raw ? JSON.parse(raw) : null;
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r) { ctx.setFont(FONT.body); ctx.fillText('no data', 0, 0); return; }
  ctx.setFont(12); ctx.fillText('Two panes — ingredients | steps', 0, 0);

  var top = 20, colGap = 16;
  var lw = Math.round(W * 0.42), rx = lw + colGap, rw = W - rx;
  ctx.setLineWidth(RULE); ctx.fillRect(lw + colGap / 2, top, RULE, H - top); // divider

  // Left: ingredients
  var y = top;
  ctx.setFont(16); ctx.fillText('INGREDIENTS', 0, y); y += 22;
  ctx.setFont(14);
  var ings = r.ingredients || [];
  for (var i = 0; i < ings.length; i++) {
    var it = ings[i];
    var amt = wrapText(ctx, it.amt || '', lw);
    for (var a = 0; a < amt.length; a++) { ctx.fillText(amt[a], 0, y); y += 16; }
    var itm = wrapText(ctx, it.item, lw);
    ctx.setFont(15);
    for (var b = 0; b < itm.length; b++) { ctx.fillText(itm[b], 0, y); y += 18; }
    ctx.setFont(14);
    y += 6;
  }

  // Right: method
  var ry = top;
  ctx.setFont(16); ctx.fillText('METHOD', rx, ry); ry += 22;
  ctx.setFont(15);
  var steps = r.steps || [];
  for (var s = 0; s < steps.length && ry < H - 16; s++) {
    ctx.fillText((s + 1) + '.', rx, ry);
    var ls = wrapText(ctx, steps[s], rw - 22);
    for (var j = 0; j < ls.length && ry < H - 16; j++) { ctx.fillText(ls[j], rx + 22, ry); ry += 19; }
    ry += 8;
  }
}};
