// Directions v2 design: a way in from the map itself. A tapped pin (or a
// search result) opens a card with Directions next to Details.
var M = require('../dirsheet@full/_mock.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, K = M.KEY, I = M.INSET, cardH = 220;
    M.drawMap(ctx, { x: 40, y: 60, w: W - 80, h: H - cardH - 60 }, { view: { x: 0, y: 0, w: W, h: H }, noRoute: true });
    M.floatKey(ctx, 'back', I, I, K);
    M.plate(ctx, I + K + GAP, I, W - 2 * I - K - GAP, K);
    ctx.setFont(FONT.body); ctx.fillText('Search places', I + K + GAP + PAD, I + (K - 20) / 2);
    var y = H - cardH;
    ctx.setColor('#FFFFFF'); ctx.fillRect(0, y, W, cardH);
    ctx.setColor('#000000'); ctx.fillRect(0, y, W, RULE);
    ctx.setFont(26, 'bold'); ctx.fillText('The Chapel', PAD, y + PAD);
    ctx.setFont(FONT.body); ctx.fillText('Live music tonight · 9 PM', PAD, y + PAD + 36);
    ctx.setFont(FONT.small); ctx.fillText('2.3 mi · 777 Valencia St', PAD, y + PAD + 62);
    var by = H - I - K, bw = Math.floor((W - 2 * PAD - GAP) / 2);
    M.floatKey(ctx, 'Details', PAD, by, bw, K);
    M.floatKey(ctx, 'Directions', PAD + bw + GAP, by, bw, K, true);
  }
};
