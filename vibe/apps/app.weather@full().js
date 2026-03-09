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
    var PAD = 20;
    var GAP = 8;

    if (env.input.key === 'Escape') { env.back(); return; }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Header
    var y = PAD;
    ctx.setFont(18);
    ctx.fillText('< Back', PAD, y);
    env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');
    ctx.setFont(22);
    var ttm = ctx.measureText('WEATHER');
    ctx.fillText('WEATHER', Math.floor((W - ttm.w) / 2), y);
    y += ttm.h + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP;

    // City
    ctx.setFont(16);
    var cm = ctx.measureText(s.city);
    ctx.fillText(s.city, Math.floor((W - cm.w) / 2), y);
    y += cm.h + GAP;

    // Weather icon
    var iconMap = {
      'Sunny': '( )',
      'Cloudy': '(~~)',
      'Rain': '(~)\'',
      'Fog': '= = =',
      'Partly Cloudy': '(~) '
    };
    ctx.setFont(36);
    var icon = iconMap[s.condition] || '?';
    var icm = ctx.measureText(icon);
    ctx.fillText(icon, Math.floor((W - icm.w) / 2), y);
    y += icm.h + GAP * 2;

    // Current temp — big and bold
    ctx.setFont(64);
    var tempStr = s.tempF + 'F';
    var tm = ctx.measureText(tempStr);
    ctx.fillText(tempStr, Math.floor((W - tm.w) / 2), y);
    y += tm.h + GAP;

    // Condition
    ctx.setFont(20);
    var condm = ctx.measureText(s.condition);
    ctx.fillText(s.condition, Math.floor((W - condm.w) / 2), y);
    y += condm.h + GAP * 2;

    // Details row
    ctx.setFont(16);
    var details = [
      'Humidity: ' + s.humidity + '%',
      'Wind: ' + s.wind + ' mph',
    ];
    var detW = Math.floor(W / details.length);
    for (var i = 0; i < details.length; i++) {
      var dm = ctx.measureText(details[i]);
      ctx.fillText(details[i], Math.floor(detW * i + (detW - dm.w) / 2), y);
    }
    var detM = ctx.measureText(details[0]);
    y += detM.h + GAP * 2;

    // Thick rule
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP * 2;

    // 7-Day Forecast header
    ctx.setFont(20);
    var fcM = ctx.measureText('7-DAY FORECAST');
    ctx.fillText('7-DAY FORECAST', PAD, y);
    y += fcM.h + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP;

    // Forecast rows
    var rowH = 48;
    for (var i = 0; i < s.forecast.length; i++) {
      var f = s.forecast[i];
      var ry = y + i * rowH;
      if (ry + rowH > H - GAP) break;

      ctx.setFont(18);
      var dayM = ctx.measureText(f.day);
      ctx.fillText(f.day, PAD, ry + Math.floor((rowH - dayM.h) / 2));

      ctx.setFont(15);
      ctx.setAlpha(0.7);
      var condM = ctx.measureText(f.cond);
      ctx.fillText(f.cond, PAD + 60, ry + Math.floor((rowH - condM.h) / 2));
      ctx.setAlpha(1);

      // Temperature bar
      var barX = 200;
      var barW = W - barX - 100;
      var minT = 45;
      var maxT = 80;
      var loX = barX + Math.floor(barW * (f.lo - minT) / (maxT - minT));
      var hiX = barX + Math.floor(barW * (f.hi - minT) / (maxT - minT));
      ctx.setAlpha(0.7);
      ctx.fillRect(barX, ry + 14, barW, GAP);
      ctx.setAlpha(1);
      ctx.fillRect(loX, ry + 14, hiX - loX, GAP);

      // Temps
      ctx.setFont(16);
      var loM = ctx.measureText(f.lo + '');
      ctx.fillText(f.lo + '', W - 80, ry + Math.floor((rowH - loM.h) / 2));
      ctx.setAlpha(0.6);
      ctx.fillText('/', W - 56, ry + Math.floor((rowH - loM.h) / 2));
      ctx.setAlpha(1);
      ctx.fillText(f.hi + '', W - 46, ry + Math.floor((rowH - loM.h) / 2));

      if (i < s.forecast.length - 1) {
        ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
      }
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
