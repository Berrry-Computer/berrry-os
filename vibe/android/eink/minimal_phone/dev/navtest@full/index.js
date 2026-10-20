// Fixture for tools/kindle/nav-policy-test.sh: the kernel's navigation and
// instance-lifetime policy (lib/_runtime.js (d), (e)). Every lifecycle call is
// logged so the test can count them:
//   navtest_init d=<depth>      init ran (a NEW instance)
//   navtest_destroy d=<depth>   destroy ran
// Taps: "push" navigates to a fresh parameterized instance one level deeper,
// "pushsame" re-pushes the singleton, "back" pops.
module.exports = {
  init: function (env) {
    var d = (env.params && env.params.d) || 0;
    env.state.inits = (env.state.inits || 0) + 1;
    env.log('navtest_init d=' + d + ' inits=' + env.state.inits);
    // The root keeps a slow timer: covered and shown again it must get it
    // back without a second init.
    if (d === 0) env.timer(60000);
  },
  onInput: function (events, env) {
    var d = (env.params && env.params.d) || 0;
    for (var i = 0; i < events.length; i++) {
      var hit = events[i].hit;
      if (hit === 'push') env.navigate('app.navtest@full()', { d: d + 1 });
      else if (hit === 'pushsame') env.navigate('app.navtest@full()');
      else if (hit === 'back') env.back();
    }
    return true;
  },
  render: function (ctx, env) {
    var d = (env.params && env.params.d) || 0;
    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    ctx.setFont(FONT.title);
    ctx.fillText('nav depth ' + d, PAD, PAD);
    var w = env.w || 600;
    var bw = Math.floor((w - PAD * 2 - GAP * 2) / 3);
    drawButton(ctx, env, 'Push', PAD, 100, bw, 80, 'push');
    drawButton(ctx, env, 'Same', PAD + bw + GAP, 100, bw, 80, 'pushsame');
    drawButton(ctx, env, 'Back', PAD + (bw + GAP) * 2, 100, bw, 80, 'back');
  },
  destroy: function (env) {
    var d = (env.params && env.params.d) || 0;
    env.log('navtest_destroy d=' + d);
  }
};
