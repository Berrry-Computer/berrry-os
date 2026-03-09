export default {
  name: 'display.battery',
  params: {},

  init(env) {
    env.timer(30000);
  },

  render(ctx, env) {
    const W = env.w;
    const H = env.h;
    const pct = env.system.battery;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Battery percentage text
    ctx.setFont(22);
    const label = pct + '%';
    const tm = ctx.measureText(label);
    ctx.fillText(label, 16, Math.floor((H - tm.h) / 2));

    // Battery bar - keep it compact
    const barX = 16 + tm.w + 12;
    const barY = Math.floor(H / 2) - 10;
    const barW = Math.min(200, W - barX - 40);
    const barH = 20;

    ctx.strokeRect(barX, barY, barW, barH);

    // Battery terminal nub
    ctx.fillRect(barX + barW, barY + 5, 4, 10);

    // Fill level
    const fillW = Math.floor((barW - 4) * pct / 100);
    ctx.fillRect(barX + 2, barY + 2, fillW, barH - 4);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
