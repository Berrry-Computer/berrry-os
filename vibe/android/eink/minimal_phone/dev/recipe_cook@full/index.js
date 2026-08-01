// Design preview: COOK MODE — one step at a time, huge font, tap to advance.
module.exports = { render: function (ctx, env) {
  var raw = env.fs.read('recipes/banana-nut-bread.json');
  var r = raw ? JSON.parse(raw) : null;
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r) { ctx.setFont(FONT.body); ctx.fillText('no data', 0, 0); return; }
  ctx.setFont(11); ctx.fillText('Cook mode — one big step, hands-free', 0, 0);

  var steps = r.steps || [];
  var idx = 1;                         // show step 2 as the sample
  var y = 24;
  ctx.setFont(15); ctx.fillText('STEP ' + (idx + 1) + '  /  ' + steps.length, 0, y);
  y += 26;
  ctx.setLineWidth(RULE); ctx.fillRect(0, y, W, RULE); y += 14;

  ctx.setFont(26);
  var ls = wrapText(ctx, steps[idx] || '', W - 4);
  for (var i = 0; i < ls.length; i++) { ctx.fillText(ls[i], 0, y); y += 32; }

  // prev / next affordances pinned near the bottom
  var by = H - 44;
  ctx.setLineWidth(RULE); ctx.fillRect(0, by - 10, W, RULE);
  ctx.setColor('#000000');
  ctx.fillRect(0, by, 70, 36); ctx.setColor('#FFFFFF'); ctx.setFont(20); ctx.fillText('<', 28, by + 8);
  ctx.setColor('#000000');
  ctx.fillRect(W - 70, by, 70, 36); ctx.setColor('#FFFFFF'); ctx.fillText('>', W - 42, by + 8);
  ctx.setColor('#000000'); ctx.setFont(14);
  centerText(ctx, 'tap to advance', by + 10, W);
}};
