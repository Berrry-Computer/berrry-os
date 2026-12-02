// Directions v2 design: off route. The banner says what is happening while
// the new route loads; the old line stays until it lands.
var U = require('../dirhead@full/_ui.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h, t = 1.3, me = U.W.along(U.W.CITY.route, t);
    U.W.draw(ctx, { x: 0, y: 0, w: W, h: H }, U.W.CITY,
             { x: me.x, y: me.y, ax: W / 2, ay: H * 0.62, mpp: 1.7, rot: me.head }, { progress: t, offRoute: true });
    U.statusBanner(ctx, env, 'Rerouting...', 'You left the route on Mission St');
    U.bottomRow(ctx, env, '19 min · 1.0 mi', 'arrive 9:43 PM', ['list', 'close']);
  }
};
