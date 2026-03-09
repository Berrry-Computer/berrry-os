export default {
  name: 'display.clock',
  params: { format: '24h' },

  init(env) {
    env.timer(60000);
  },

  render(ctx, env) {
    const W = env.w;
    const H = env.h; // small = 80

    ctx.clear('#FFFFFF');

    const now = env.system.time;
    const hours = now.getHours();
    const minutes = now.getMinutes();

    let display;
    if (env.params.format === '12h') {
      const h = hours % 12 || 12;
      const ampm = hours < 12 ? 'AM' : 'PM';
      display = `${h}:${String(minutes).padStart(2, '0')} ${ampm}`;
    } else {
      display = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
    }

    ctx.setColor('#000000');
    ctx.setAlpha(1);
    ctx.setFont(48);
    const m = ctx.measureText(display);
    const x = Math.floor((W - m.w) / 2);
    const y = Math.floor((H - m.h) / 2) + m.h;
    ctx.fillText(display, x, y);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
