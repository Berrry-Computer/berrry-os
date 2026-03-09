export default {
  name: 'display.battery',
  params: {},

  init(env) {
    env.timer(30000);
  },

  render(ctx, env) {
    const W = env.w;
    const H = env.h; // small = 80
    const pct = env.system.battery;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Battery percentage text
    ctx.setFont(28);
    const label = `${pct}%`;
    const tm = ctx.measureText(label);
    ctx.fillText(label, 20, Math.floor(H / 2) + Math.floor(tm.h / 2));

    // Battery bar outline
    const barX = 20 + tm.w + 16;
    const barY = Math.floor(H / 2) - 12;
    const barW = W - barX - 30;
    const barH = 24;

    ctx.strokeRect(barX, barY, barW, barH);

    // Battery terminal nub
    ctx.fillRect(barX + barW, barY + 6, 6, 12);

    // Fill level
    const fillW = Math.floor((barW - 4) * pct / 100);
    ctx.fillRect(barX + 2, barY + 2, fillW, barH - 4);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
