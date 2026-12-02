// JS busy -- a runaway-script fixture for the "JS never blocks main" check.
//
// Every timer repaint spins the JS thread for params.ms (default 2000) out of each
// params.ms + 100, so the widget thread is almost never free. Taps and Back
// wait for the spin (input policy is JS); the host's main/UI thread must not:
// on Android watch `debug.vibe.glue_meter=1` (input age at the glue thread)
// and logcat for ANR while this is up.

function spinMs(env) {
  var p = env.params || {};
  return p.ms > 0 ? p.ms : 2000;
}

module.exports = {
  init: function (env) {
    env.state.spins = 0;
    env.timer(spinMs(env) + 100);
  },
  // Declines everything, so Back takes the kernel's default pop.
  onInput: function () {
    return false;
  },
  render: function (ctx, env) {
    var end = Date.now() + spinMs(env);
    while (Date.now() < end) {}
    env.state.spins++;
    ctx.clear('#FFFFFF');
    var y = drawHeader(ctx, env, 'JS busy');
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    ctx.fillText('Spinning ' + spinMs(env) + ' ms per tick', PAD, y + PAD);
    ctx.fillText('Spins: ' + env.state.spins, PAD, y + PAD + 40);
  },
  destroy: function (env) {
    env.cancelTimers();
  },
};
