// Renders app.ask (with demo params) embedded at the full testbed canvas, so
// `vibe-testbed 'app.asksize@full()' --w 584 --h 140` shows the inline ask
// layout at an arbitrary box size — for debugging cramped overlap.
module.exports = {
  name: 'app.asksize',
  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    env.render('app.ask@full()', {
      x: 0, y: 0, w: env.w, h: env.h, embedded: true,
      params: { q: 'Pick a city', a: 'Paris', b: 'Tokyo', c: 'NYC' }
    });
  }
};
