// Home: sheet apps sit with the other tiles; each is office/<name>/app.json
// over a sheet. "Sheet apps" section, plus the agent's latest.
var M = require('../offhome@full/_mock.js');

var APPS = [['Home stock', 'Items · 5'], ['Expenses', 'Nov · $812'], ['Reading list', '2 reading'], ['Habits', '4/5 today'], ['Packing', '12 left'], ['+ New', 'ask an agent']];

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Sheet apps') + PAD;
    var tw = (W - PAD * 2 - GAP) / 2, th = 120;
    APPS.forEach(function (a, i) {
      var tx = x + (i % 2) * (tw + GAP), ty = y + Math.floor(i / 2) * (th + GAP);
      var last = i === APPS.length - 1;
      ctx.setLineWidth(last ? 1 : RULE); ctx.strokeRect(tx, ty, tw, th); ctx.setLineWidth(1);
      if (!last) { ctx.strokeRect(tx + 14, ty + 14, 40, 30); ctx.fillRect(tx + 14, ty + 14, 40, 8); ctx.fillRect(tx + 33, ty + 22, 2, 22); }
      ctx.setFont(FONT.body, 'bold'); ctx.fillText(a[0], tx + 14, ty + 58, tw - 28);
      ctx.setFont(FONT.small); ctx.fillText(a[1], tx + 14, ty + 86, tw - 28);
    });
    y += 3 * (th + GAP) + PAD;
    M.para(ctx, 'Each tile is a sheet plus a small app.json. Edit the sheet in Excel, or tap through the app: it is the same file.', x, y, W - PAD * 2, FONT.body);
  }
};
