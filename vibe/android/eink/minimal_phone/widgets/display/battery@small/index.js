module.exports = {
  name: 'display.battery',
  params: {},

  init(env) {
    env.timer(30000);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    // env.system.battery is a constant 100 on Android and -1/null when the host
    // cannot read it; batteryLevel() returns a real reading or null.
    var known = batteryLevel(env);
    var pct = known != null ? known : 0;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Battery percentage
    ctx.setFont(FONT.title, 'bold');
    var label = known != null ? pct + '%' : '--';
    var tm = ctx.measureText(label);
    ctx.fillText(label, PAD, Math.floor((H - tm.height) / 2));

    // Battery bar
    var barX = PAD + tm.width + GAP * 2;
    var barH = 20;
    var barY = Math.floor(H / 2) - Math.floor(barH / 2);
    var barW = Math.min(200, W - barX - PAD - 4);

    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(barX, barY, barW, barH);
    ctx.setLineWidth(1);
    ctx.fillRect(barX + barW, barY + 5, 4, 10);

    var fillW = Math.floor((barW - 4) * pct / 100);
    ctx.fillRect(barX + 3, barY + 3, Math.max(0, fillW - 2), barH - 6);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
