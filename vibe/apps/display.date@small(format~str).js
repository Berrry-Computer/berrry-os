var _days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var _months = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

module.exports = {
  name: 'display.date',
  params: { format: 'long' },

  init(env) {},

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var now = env.system.time;

    var display;
    if (env.params.format === 'short') {
      display = _days[now.getDay()].slice(0, 3) + ', ' + _months[now.getMonth()].slice(0, 3) + ' ' + now.getDate();
    } else {
      display = _days[now.getDay()] + ', ' + _months[now.getMonth()] + ' ' + now.getDate();
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setFont(FONT.heading);
    var m = ctx.measureText(display);
    ctx.fillText(display, Math.max(PAD, Math.floor((W - m.width) / 2)), Math.floor((H - m.height) / 2));

    // Re-arm synced to next minute
    var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
    env.timer(Math.max(1000, msToNextMin));
  },

  destroy(env) {
    env.cancelTimers();
  }
};
