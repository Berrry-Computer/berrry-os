// Design preview: TIMELINE — numbered step nodes down a rail, big step text.
module.exports = { render: function (ctx, env) {
  var raw = env.fs.read('recipes/banana-nut-bread.json');
  var r = raw ? JSON.parse(raw) : null;
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF'); ctx.setColor('#000000');
  if (!r) { ctx.setFont(FONT.body); ctx.fillText('no data', 0, 0); return; }
  ctx.setFont(12); ctx.fillText('Timeline — follow the rail top to bottom', 0, 0);

  var steps = r.steps || [];
  var railX = 20, nodeR = 13, tx = railX + nodeR + 16;
  var y = 26;
  // rail
  ctx.setLineWidth(RULE);
  var railTop = y + nodeR, railBot = H - 10;
  ctx.fillRect(railX - 1, railTop, RULE, railBot - railTop);
  for (var s = 0; s < steps.length && y < H - 40; s++) {
    var ls = wrapText(ctx, steps[s], W - tx - 4);
    var cy = y + nodeR;
    // node with number
    ctx.setColor('#000000'); ctx.fillCircle(railX, cy, nodeR);
    ctx.setColor('#FFFFFF'); ctx.setFont(15);
    var num = String(s + 1), nm = ctx.measureText(num);
    ctx.fillText(num, railX - nm.width / 2, cy - 8);
    ctx.setColor('#000000'); ctx.setFont(16);
    for (var j = 0; j < ls.length; j++) { ctx.fillText(ls[j], tx, y + j * 20); }
    y += Math.max(nodeR * 2 + 12, ls.length * 20 + 12);
  }
}};
