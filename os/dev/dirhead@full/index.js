// Directions v2 design: Navigate heading-up. The map turns so the road ahead
// points up; you sit low with room to see the turn; a compass key shows
// north and switches to north-up. Preview only (mock world).
var U = require('./_ui.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, t = 1.62, me = U.W.along(U.W.CITY.route, t);
    U.W.draw(ctx, { x: 0, y: 0, w: W, h: H }, U.W.CITY,
             { x: me.x, y: me.y, ax: W / 2, ay: H * 0.66, mpp: 1.7, rot: me.head }, { progress: t });
    var y = U.banner(ctx, env, { turn: 'left', dist: '400 ft', verb: 'Turn left onto', street: 'Valencia St' },
                     { turn: 'right', street: '19th St', dist: '0.6 mi' });
    U.W.compass(ctx, W - U.M.INSET - U.M.KEY, y + GAP, U.M.KEY, me.head);
    U.bottomRow(ctx, env, '18 min · 0.9 mi', 'arrive 9:42 PM', ['list', 'close']);
  }
};
