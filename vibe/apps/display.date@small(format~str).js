export default {
  name: 'display.date',
  params: { format: 'long' },

  init(env) {
    env.timer(60000);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var PAD = 20;
    var GAP = 8;
    var now = env.system.time;

    var days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    var months = ['January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'];

    var display;
    if (env.params.format === 'short') {
      display = days[now.getDay()].slice(0, 3) + ', ' + months[now.getMonth()].slice(0, 3) + ' ' + now.getDate();
    } else {
      display = days[now.getDay()] + ', ' + months[now.getMonth()] + ' ' + now.getDate();
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);
    ctx.setFont(28);
    var m = ctx.measureText(display);
    ctx.fillText(display, Math.max(PAD, Math.floor((W - m.w) / 2)), Math.floor((H - m.h) / 2));
  },

  destroy(env) {
    env.cancelTimers();
  }
};
