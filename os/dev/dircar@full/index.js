// Directions v2 design: driving. Heading-up, zoomed out with speed (here a
// freeway), distances in miles, the exit named in the banner.
var U = require('../dirhead@full/_ui.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, t = 0.55, me = U.W.along(U.W.HIGHWAY.route, t);
    U.W.draw(ctx, { x: 0, y: 0, w: W, h: H }, U.W.HIGHWAY,
             { x: me.x, y: me.y, ax: W / 2, ay: H * 0.7, mpp: 24, rot: me.head }, { progress: t });
    var y = U.banner(ctx, env, { turn: 'slight-left', dist: '4.8 mi', verb: 'Keep left to stay on', street: 'I-80 W' },
                     { turn: 'slight-right', street: 'Exit 13 · Ashby Ave', dist: '' });
    U.W.compass(ctx, W - U.M.INSET - U.M.KEY, y + GAP, U.M.KEY, me.head);
    U.bottomRow(ctx, env, '1 h 48 · 104 mi', 'arrive 3:24 PM · 64 mph', ['list', 'close']);
  }
};
