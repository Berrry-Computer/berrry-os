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
    initState(env, { tempF: 64, condition: 'Partly Cloudy', humidity: 72, wind: 8 });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'WEATHER');

    // City
    ctx.setFont(FONT.small);
    centerText(ctx, s.city, y, W);
    var cm = ctx.measureText(s.city);
    y += cm.height + GAP;

    // Weather icon
    var iconMap = {
      'Sunny': '( )',
      'Cloudy': '(~~)',
      'Rain': '(~)\'',
      'Fog': '= = =',
      'Partly Cloudy': '(~) '
    };
    ctx.setFont(36);
    centerText(ctx, iconMap[s.condition] || '?', y, W);
    var icm = ctx.measureText(iconMap[s.condition] || '?');
    y += icm.height + GAP * 2;

    // Current temp
    ctx.setFont(FONT.jumbo);
    centerText(ctx, s.tempF + 'F', y, W);
    var tm = ctx.measureText(s.tempF + 'F');
    y += tm.height + GAP;

    // Condition
    ctx.setFont(FONT.section);
    centerText(ctx, s.condition, y, W);
    var condm = ctx.measureText(s.condition);
    y += condm.height + GAP * 2;

    // Details row
    ctx.setFont(FONT.body);
    var details = [
      'Humidity: ' + s.humidity + '%',
      'Wind: ' + s.wind + ' mph',
    ];
    var detW = Math.floor(W / details.length);
    for (var i = 0; i < details.length; i++) {
      var dm = ctx.measureText(details[i]);
      ctx.fillText(details[i], Math.floor(detW * i + (detW - dm.width) / 2), y);
    }
    var detM = ctx.measureText(details[0]);
    y += detM.height + GAP * 2;

    // Thick rule
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP * 2;

    // 7-Day Forecast header
    ctx.setFont(FONT.section);
    var fcM = ctx.measureText('7-DAY FORECAST');
    ctx.fillText('7-DAY FORECAST', PAD, y);
    y += fcM.height + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP;

    // Forecast rows
    ctx.setFont(FONT.body);
    var rowTextM = ctx.measureText('Mg');
    var rowH = rowTextM.height * 2 + GAP * 2;

    var maxDayW = 0;
    var maxCondW = 0;
    ctx.setFont(FONT.body);
    for (var d = 0; d < s.forecast.length; d++) {
      var dw = ctx.measureText(s.forecast[d].day).width;
      if (dw > maxDayW) maxDayW = dw;
    }
    ctx.setFont(FONT.label);
    for (var d = 0; d < s.forecast.length; d++) {
      var cw = ctx.measureText(s.forecast[d].cond).width;
      if (cw > maxCondW) maxCondW = cw;
    }

    ctx.setFont(FONT.small);
    var tempColW = ctx.measureText('00 / 00').width + PAD;

    var barX = PAD + maxDayW + GAP + maxCondW + GAP * 2;
    var barW = W - barX - tempColW;

    for (var i = 0; i < s.forecast.length; i++) {
      var f = s.forecast[i];
      var ry = y + i * rowH;
      if (ry + rowH > H - GAP) break;

      ctx.setFont(FONT.body);
      var dayM = ctx.measureText(f.day);
      ctx.fillText(f.day, PAD, ry + Math.floor((rowH - dayM.height) / 2));

      ctx.setFont(FONT.label);
      var condM = ctx.measureText(f.cond);
      ctx.fillText(f.cond, PAD + maxDayW + GAP, ry + Math.floor((rowH - condM.height) / 2));

      // Temperature bar
      var minT = 45;
      var maxT = 80;
      var loX = barX + Math.floor(barW * (f.lo - minT) / (maxT - minT));
      var hiX = barX + Math.floor(barW * (f.hi - minT) / (maxT - minT));
      var barYPos = ry + Math.floor((rowH - GAP) / 2);
      ctx.fillRect(barX, barYPos, barW, GAP);
      ctx.fillRect(loX, barYPos, hiX - loX, GAP);

      // Temps — right-aligned
      ctx.setFont(FONT.small);
      var loStr = f.lo + '';
      var hiStr = f.hi + '';
      var loM = ctx.measureText(loStr);
      var hiM = ctx.measureText(hiStr);
      var slashM = ctx.measureText('/');
      var tempsW = loM.width + GAP + slashM.width + GAP + hiM.width;
      var tempsX = W - PAD - tempsW;
      var tempY = ry + Math.floor((rowH - loM.height) / 2);
      ctx.fillText(loStr, tempsX, tempY);
      ctx.fillText('/', tempsX + loM.width + GAP, tempY);
      ctx.fillText(hiStr, tempsX + loM.width + GAP + slashM.width + GAP, tempY);

      if (i < s.forecast.length - 1) {
        ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
      }
    }
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var r = Math.floor(Math.min(w, h) * 0.16);
    // Sun body (filled for boldness)
    ctx.fillCircle(cx, cy, r);
    // Inner white circle for ring effect
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, r - 3);
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, 3);
    // Rays (double lines for thickness)
    var rl = Math.floor(Math.min(w, h) * 0.12);
    var ro = r + 3;
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4;
      var cos = Math.cos(a), sin = Math.sin(a);
      var x1 = cx + Math.floor(cos * ro), y1 = cy + Math.floor(sin * ro);
      var x2 = cx + Math.floor(cos * (ro + rl)), y2 = cy + Math.floor(sin * (ro + rl));
      ctx.drawLine(x1, y1, x2, y2);
      // Thicken: offset perpendicular
      if (i % 2 === 0) {
        ctx.drawLine(x1 + 1, y1, x2 + 1, y2);
        ctx.drawLine(x1, y1 + 1, x2, y2 + 1);
      }
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
