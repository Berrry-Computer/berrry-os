// Design preview: CARD — classic typographic recipe (ingredients + method).
module.exports = { render: function (ctx, env) {
  var raw = env.fs.read('recipes/banana-nut-bread.json');
  var r = raw ? JSON.parse(raw) : null;
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r) { ctx.setFont(FONT.body); ctx.fillText('no data', 0, 0); return; }
  ctx.setFont(11); ctx.fillText('Classic card — no grid, clean type', 0, 0);

  var y = 20;
  ctx.setFont(16); ctx.fillText('INGREDIENTS', 0, y); y += 20;
  ctx.setLineWidth(RULE); ctx.fillRect(0, y, W, RULE); y += 8;
  var ings = r.ingredients || [];
  ctx.setFont(14);
  for (var i = 0; i < ings.length; i++) {
    var it = ings[i];
    var amt = it.amt || '', item = it.item;
    ctx.fillText(truncateText(ctx, amt, 150), 0, y);
    ctx.fillText(truncateText(ctx, item, W - 160), 158, y);
    y += 17;
  }
  y += 10;
  ctx.setFont(16); ctx.fillText('METHOD', 0, y); y += 20;
  ctx.setLineWidth(RULE); ctx.fillRect(0, y, W, RULE); y += 8;
  var steps = r.steps || [];
  ctx.setFont(14);
  for (var s = 0; s < steps.length && y < H - 16; s++) {
    ctx.fillText((s + 1) + '.', 0, y);
    var ls = wrapText(ctx, steps[s], W - 24);
    for (var j = 0; j < ls.length && y < H - 16; j++) { ctx.fillText(ls[j], 22, y); y += 17; }
    y += 4;
  }
}};
