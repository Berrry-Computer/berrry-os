export default {
  name: 'app.weather',
  params: {},

  init(env) {
    var s = env.state;
    if (!s.city) s.city = 'San Francisco';
    if (!s.forecast) {
      s.forecast = [
        { day: 'Mon', hi: 68, lo: 54, cond: 'Sunny' },
        { day: 'Tue', hi: 65, lo: 52, cond: 'Cloudy' },
        { day: 'Wed', hi: 61, lo: 50, cond: 'Rain' },
        { day: 'Thu', hi: 63, lo: 51, cond: 'Fog' },
        { day: 'Fri', hi: 70, lo: 55, cond: 'Sunny' },
        { day: 'Sat', hi: 72, lo: 56, cond: 'Sunny' },
        { day: 'Sun', hi: 67, lo: 53, cond: 'Cloudy' },
      ];
    }
    if (s.tempF == null) s.tempF = 64;
    if (!s.condition) s.condition = 'Partly Cloudy';
    if (s.humidity == null) s.humidity = 72;
    if (s.wind == null) s.wind = 8;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (env.input.key === 'Escape') { env.back(); return; }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    ctx.setFont(18);
    ctx.fillText('< Back', 12, 28);
    env.hitZone(0, 0, 100, 40, 'back_btn');
    var title = 'Weather';
    var ttm = ctx.measureText(title);
    ctx.fillText(title, Math.floor((W - ttm.w) / 2), 28);

    // City
    ctx.setFont(16);
    ctx.setAlpha(0.5);
    var cm = ctx.measureText(s.city);
    ctx.fillText(s.city, Math.floor((W - cm.w) / 2), 56);
    ctx.setAlpha(1);

    // Big weather icon (ASCII art style)
    var iconMap = {
      'Sunny': '( )',
      'Cloudy': '(~~)',
      'Rain': '(~)\'',
      'Fog': '= = =',
      'Partly Cloudy': '(~) '
    };
    ctx.setFont(48);
    var icon = iconMap[s.condition] || '?';
    var icm = ctx.measureText(icon);
    ctx.fillText(icon, Math.floor((W - icm.w) / 2), 130);

    // Current temp
    ctx.setFont(72);
    var tempStr = s.tempF + 'F';
    var tm = ctx.measureText(tempStr);
    ctx.fillText(tempStr, Math.floor((W - tm.w) / 2), 200);

    // Condition
    ctx.setFont(20);
    var condm = ctx.measureText(s.condition);
    ctx.fillText(s.condition, Math.floor((W - condm.w) / 2), 260);

    // Details row
    var detY = 280;
    ctx.setFont(14);
    ctx.setAlpha(0.5);

    var details = [
      'Humidity: ' + s.humidity + '%',
      'Wind: ' + s.wind + ' mph',
    ];
    var detW = Math.floor(W / details.length);
    for (var i = 0; i < details.length; i++) {
      var dm = ctx.measureText(details[i]);
      ctx.fillText(details[i], Math.floor(detW * i + (detW - dm.w) / 2), detY);
    }
    ctx.setAlpha(1);

    // Divider
    ctx.setAlpha(0.15);
    ctx.drawLine(16, 310, W - 16, 310);
    ctx.setAlpha(1);

    // 7-day forecast
    ctx.setFont(16);
    ctx.setAlpha(0.5);
    ctx.fillText('7-Day Forecast', 16, 336);
    ctx.setAlpha(1);

    var forecastY = 350;
    var rowH = 56;
    for (var i = 0; i < s.forecast.length; i++) {
      var f = s.forecast[i];
      var y = forecastY + i * rowH;
      if (y > H - 10) break;

      ctx.setFont(18);
      ctx.fillText(f.day, 24, y + 24);

      // Condition
      ctx.setFont(14);
      ctx.setAlpha(0.5);
      ctx.fillText(f.cond, 80, y + 24);
      ctx.setAlpha(1);

      // Hi/Lo bar
      var barX = 200;
      var barW = W - barX - 100;
      var minT = 45;
      var maxT = 80;
      var loX = barX + Math.floor(barW * (f.lo - minT) / (maxT - minT));
      var hiX = barX + Math.floor(barW * (f.hi - minT) / (maxT - minT));
      ctx.setAlpha(0.2);
      ctx.fillRect(barX, y + 16, barW, 8);
      ctx.setAlpha(1);
      ctx.fillRect(loX, y + 16, hiX - loX, 8);

      // Temps
      ctx.setFont(16);
      ctx.fillText(f.lo + '', W - 80, y + 24);
      ctx.setAlpha(0.5);
      ctx.fillText('/', W - 56, y + 24);
      ctx.setAlpha(1);
      ctx.fillText(f.hi + '', W - 46, y + 24);

      if (i < s.forecast.length - 1) {
        ctx.setAlpha(0.08);
        ctx.drawLine(24, y + rowH - 1, W - 24, y + rowH - 1);
        ctx.setAlpha(1);
      }
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
