// Directions v2 design: Overview. Same layout as today; miles, a fix
// accuracy that refines then settles, chips that say why a mode is missing,
// "Steps" spelled out.
var M = require('../dirsheet@full/_mock.js');

function chips(ctx, x, y, w, h, list) {
  var n = list.length, cw = Math.floor((w - GAP * (n - 1)) / n);
  for (var i = 0; i < n; i++) {
    var c = list[i], cx = x + i * (cw + GAP), on = !!c.on;
    ctx.setColor(on ? '#000000' : '#FFFFFF'); ctx.fillRect(cx, y, cw, h);
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(cx, y, cw, h); ctx.setLineWidth(1);
    ctx.setColor(on ? '#FFFFFF' : '#000000');
    ctx.setFont(FONT.small); var a = ctx.measureText(c.name);
    ctx.setFont(FONT.body, 'bold'); var b = ctx.measureText(c.time);
    var ty = y + (h - a.height - b.height - 2) / 2;
    ctx.setFont(FONT.small); ctx.fillText(c.name, cx + (cw - a.width) / 2, ty);
    ctx.setFont(FONT.body, 'bold'); ctx.fillText(c.time, cx + (cw - b.width) / 2, ty + a.height + 2);
  }
  ctx.setColor('#000000');
}

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, K = M.KEY, I = M.INSET;
    var topH = I + K + GAP + 60, botY = H - I - K;
    M.drawMap(ctx, { x: 70, y: topH + 40, w: W - 140, h: botY - K - GAP - topH - 60 }, { view: { x: 0, y: 0, w: W, h: H } });
    M.floatKey(ctx, 'back', I, I, K);
    M.fromTo(ctx, I + K + GAP, I, W - 2 * I - K - GAP, K / 2);
    ctx.setColor('#FFFFFF'); ctx.fillRect(I + K + GAP + 140, I + 6, 120, 24);
    ctx.setColor('#000000'); ctx.setFont(FONT.small); ctx.fillText('±40 ft', I + K + GAP + 146, I + 10);
    chips(ctx, I, I + K + GAP, W - 2 * I, 60,
          [{ name: 'Walk', time: '44 min', on: true }, { name: 'Bike', time: '14 min' }, { name: 'Car', time: '8 min' }]);
    var sw = 170, pw = W - 2 * I - sw - GAP;
    M.plate(ctx, I, botY, pw, K);
    ctx.setFont(FONT.title, 'bold'); ctx.fillText('44 min  ·  2.3 mi', I + GAP * 2, botY + 10, pw - GAP * 3);
    ctx.setFont(FONT.small); ctx.fillText('arrive 9:42 PM · via Market St', I + GAP * 2, botY + 42, pw - GAP * 3);
    M.floatKey(ctx, 'Start ▶', W - I - sw, botY, sw, K, true);
    M.floatKey(ctx, 'Steps', W - I - sw, botY - GAP - K, sw, K);
  }
};
