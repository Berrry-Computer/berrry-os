// Directions v2 design: arrived. GPS turns off; Done goes back to where the
// trip started (the event, the SMS), not to a bare map.
var U = require('../dirhead@full/_ui.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, rt = U.W.CITY.route, t = rt.length - 1.25, me = U.W.along(rt, t);
    var sheetH = 250;
    U.W.draw(ctx, { x: 0, y: 0, w: W, h: H - sheetH + 20 }, U.W.CITY,
             { x: me.x, y: me.y, ax: W / 2, ay: (H - sheetH) * 0.55, mpp: 1.0, rot: me.head }, { progress: t });
    var y = H - sheetH, x = PAD, K = U.M.KEY;
    ctx.setColor('#FFFFFF'); ctx.fillRect(0, y, W, sheetH);
    ctx.setColor('#000000'); ctx.fillRect(0, y, W, RULE);
    U.M.arrow(ctx, 'arrive', x, y + PAD, 56);
    ctx.setFont(26, 'bold'); ctx.fillText('You have arrived', x + 72, y + PAD + 2);
    ctx.setFont(FONT.body); ctx.fillText('The Chapel · 777 Valencia St', x + 72, y + PAD + 38, W - x - 92);
    ctx.setFont(FONT.small); ctx.fillText('0.9 mi in 19 min · on the left', x + 72, y + PAD + 64);
    var by = H - U.M.INSET - K, bw = Math.floor((W - 2 * PAD - GAP) / 2);
    U.M.floatKey(ctx, 'Event details', PAD, by, bw, K);
    U.M.floatKey(ctx, 'Done', PAD + bw + GAP, by, bw, K, true);
  }
};
