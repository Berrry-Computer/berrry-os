export default {
  name: 'display.clock',
  params: { format: '24h' },

  init(env) {
    env.timer(60000);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var PAD = 20;
    var GAP = 8;

    ctx.clear('#FFFFFF');

    var now = env.system.time;
    var hours = now.getHours();
    var minutes = now.getMinutes();

    var display;
    if (env.params.format === '12h') {
      var h = hours % 12 || 12;
      var ampm = hours < 12 ? 'AM' : 'PM';
      display = h + ':' + (minutes < 10 ? '0' : '') + minutes + ' ' + ampm;
    } else {
      display = (hours < 10 ? '0' : '') + hours + ':' + (minutes < 10 ? '0' : '') + minutes;
    }

    ctx.setColor('#000000');
    ctx.setAlpha(1);
    ctx.setFont(42);
    var m = ctx.measureText(display);
    ctx.fillText(display, Math.max(PAD, Math.floor((W - m.w) / 2)), Math.floor((H - m.h) / 2));
  },

  destroy(env) {
    env.cancelTimers();
  }
};
