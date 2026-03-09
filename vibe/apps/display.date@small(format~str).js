export default {
  name: 'display.date',
  params: { format: 'long' },

  init(env) {
    env.timer(60000);
  },

  render(ctx, env) {
    const W = env.w;
    const H = env.h; // small = 80
    const now = env.system.time;

    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const months = ['January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'];

    const dayName = days[now.getDay()];
    const monthName = months[now.getMonth()];
    const dayNum = now.getDate();

    let display;
    if (env.params.format === 'short') {
      display = `${dayName.slice(0, 3)}, ${monthName.slice(0, 3)} ${dayNum}`;
    } else {
      display = `${dayName}, ${monthName} ${dayNum}`;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);
    ctx.setFont(28);
    const m = ctx.measureText(display);
    const x = Math.floor((W - m.w) / 2);
    const y = Math.floor((H - m.h) / 2) + m.h;
    ctx.fillText(display, x, y);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
