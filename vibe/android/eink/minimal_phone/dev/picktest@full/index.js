// Renders app.pick with a few real option widgets so the pager can be reviewed
// offscreen: vibe-testbed 'app.picktest@full()' --w 600 --h 720
module.exports = {
  name: 'app.picktest',
  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    env.render('app.pick@full()', {
      x: 0, y: 0, w: env.w, h: env.h, embedded: true,
      params: {
        q: 'Which layout do you prefer?',
        o1: 'display.battery@small', l1: 'Battery',
        o2: 'view.counter@small', l2: 'Counter',
        o3: 'display.weather_week@small', l3: 'Weather week'
      }
    });
  }
};
