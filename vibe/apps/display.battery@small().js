export default {
  name: 'display.battery',
  params: {},

  init(env) {
    env.timer(30000);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var PAD = 20;
    var GAP = 8;
    var pct = env.system.battery;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Battery percentage
    ctx.setFont(22);
    var label = pct + '%';
    var tm = ctx.measureText(label);
    ctx.fillText(label, PAD, Math.floor((H - tm.h) / 2));

    // Battery bar
    var barX = PAD + tm.w + GAP * 2;
    var barH = 20;
    var barY = Math.floor(H / 2) - Math.floor(barH / 2);
    var barW = Math.min(200, W - barX - PAD - 4);

    ctx.strokeRect(barX, barY, barW, barH);
    ctx.fillRect(barX + barW, barY + 5, 4, 10);

    var fillW = Math.floor((barW - 4) * pct / 100);
    ctx.fillRect(barX + 2, barY + 2, fillW, barH - 4);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
