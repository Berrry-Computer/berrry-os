// Renders app.pick the way modal_host does (below a ~60px header band) with the
// counter shown first, so the pager position + preview clipping can be checked.
// vibe-testbed 'app.picktest@full()' --w 600 --h 800
module.exports = {
  name: 'app.picktest',
  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.fillRect(0, 56, env.w, RULE);  // simulate modal_host header strip
    env.render('app.pick@full()', {
      x: 0, y: 60, w: env.w, h: env.h - 60, embedded: true,
      params: {
        q: 'Which layout do you prefer?',
        o1: 'view.counter@small', l1: 'Counter',
        o2: 'display.battery@small', l2: 'Battery'
      }
    });
  }
};
