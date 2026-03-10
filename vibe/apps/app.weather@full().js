// Weather helpers
var _inflight = false;
function fetchWeather(env) {
  var s = env.state;
  if (_inflight) return;
  var now = Date.now();
  if (s.lastFetch && now - s.lastFetch < 600000 && s.current) {
    s.loading = false;
    return;
  }
  s.loading = true;
  _inflight = true;
  var url = 'https://api.open-meteo.com/v1/forecast'
    + '?latitude=' + s.lat + '&longitude=' + s.lon
    + '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m'
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min'
    + '&temperature_unit=fahrenheit&wind_speed_unit=mph'
    + '&timezone=auto&forecast_days=7';

  env.http(url, {}, function(res) {
    if (res.error || !res.json || !res.json.current) {
      s.error = res.error || 'API error (status ' + res.status + ')';
      s.loading = false;
      _inflight = false;
      return;
    }
    var d = res.json;
    s.current = {
      temp: Math.round(d.current.temperature_2m),
      humidity: Math.round(d.current.relative_humidity_2m),
      wind: Math.round(d.current.wind_speed_10m),
      code: d.current.weather_code
    };
    s.daily = [];
    var days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    for (var i = 0; i < d.daily.time.length; i++) {
      var date = new Date(d.daily.time[i] + 'T12:00:00');
      s.daily.push({
        day: i === 0 ? 'Today' : days[date.getDay()],
        hi: Math.round(d.daily.temperature_2m_max[i]),
        lo: Math.round(d.daily.temperature_2m_min[i]),
        code: d.daily.weather_code[i]
      });
    }
    s.lastFetch = Date.now();
    s.error = null;
    s.loading = false;
    _inflight = false;
  });
}

function weatherIcon(code) {
  if (code <= 1) return ['  \\  |  /', '   .---.', '--- (   ) ---', '   `---\'', '  /  |  \\'];
  if (code <= 3) return ['   .---.', '  (   ).', ' (___(__)','',''];
  if (code >= 51 && code <= 57) return ['   .---.', '  (   ).', ' (___(__)','  \' \' \'','  \' \''];
  if (code >= 61 && code <= 67) return ['   .---.', '  (   ).', ' (___(__)','  \' \' \' \'','  \' \' \' \''];
  if (code >= 71 && code <= 77) return ['   .---.', '  (   ).', ' (___(__)','  *  *  *','  *  *  *'];
  if (code >= 80 && code <= 82) return ['   .---.', '  (   ).', ' (___(__)','  /\'/\'/\'','  /\'/\'/\''];
  if (code >= 95) return ['   .---.', '  (   ).', ' (___(__)','  /_/_/_','   / /'];
  if (code >= 45 && code <= 48) return ['         ', ' _ - _ - _', '  _ - _ -', ' _ - _ - _',''];
  return ['   .---.', '  (   ).', ' (___(__)','',''];
}

function weatherDesc(code) {
  if (code === 0) return 'Clear Sky';
  if (code === 1) return 'Mainly Clear';
  if (code === 2) return 'Partly Cloudy';
  if (code === 3) return 'Overcast';
  if (code >= 45 && code <= 48) return 'Foggy';
  if (code >= 51 && code <= 55) return 'Drizzle';
  if (code === 56 || code === 57) return 'Freezing Drizzle';
  if (code >= 61 && code <= 65) return 'Rain';
  if (code === 66 || code === 67) return 'Freezing Rain';
  if (code >= 71 && code <= 75) return 'Snow';
  if (code === 77) return 'Snow Grains';
  if (code >= 80 && code <= 82) return 'Rain Showers';
  if (code >= 85 && code <= 86) return 'Snow Showers';
  if (code === 95) return 'Thunderstorm';
  if (code >= 96) return 'Thunderstorm + Hail';
  return 'Unknown';
}

function smallIcon(code) {
  if (code <= 1) return '( )';
  if (code <= 3) return '(~)';
  if (code >= 45 && code <= 48) return '= =';
  if (code >= 51 && code <= 57) return '(.)';
  if (code >= 61 && code <= 67) return '(\')';
  if (code >= 71 && code <= 77) return '(*)';
  if (code >= 80 && code <= 82) return '(/)';
  if (code >= 95) return '(!)';
  return '(?)';
}

export default {
  name: 'app.weather',
  params: {},

  init(env) {
    var s = env.state;
    if (!s.lat) s.lat = 37.7749;
    if (!s.lon) s.lon = -122.4194;
    if (!s.city) s.city = 'San Francisco';
    s.loading = true;
    s.error = null;
    fetchWeather(env);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // Ensure defaults (init may not have run)
    if (!s.lat) s.lat = 37.7749;
    if (!s.lon) s.lon = -122.4194;
    if (!s.city) s.city = 'San Francisco';

    if (handleBack(env)) return;

    if (env.input.hit === 'refresh_btn' || env.input.key === 'r') {
      s.lastFetch = 0;
      _inflight = false;
      fetchWeather(env);
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'WEATHER');

    if (!s.current || !s.daily) {
      fetchWeather(env);
      ctx.setFont(FONT.body);
      if (s.error) {
        centerText(ctx, s.error, y + 40, W);
        drawButton(ctx, env, 'Retry', W / 2 - 50, y + 80, 100, 36, 'refresh_btn');
      } else {
        centerText(ctx, 'Loading weather...', y + 40, W);
      }
      return;
    }

    // City name
    ctx.setFont(FONT.small);
    centerText(ctx, s.city, y, W);
    y += ctx.measureText(s.city).height + GAP / 2;

    // ASCII weather icon
    var icon = weatherIcon(s.current.code);
    ctx.setFont(FONT.body);
    for (var li = 0; li < icon.length; li++) {
      if (icon[li]) {
        centerText(ctx, icon[li], y, W);
        y += ctx.measureText('M').height + 2;
      }
    }
    y += GAP;

    // Big temperature
    ctx.setFont(FONT.jumbo);
    var tempStr = s.current.temp + '\xB0';
    centerText(ctx, tempStr, y, W);
    y += ctx.measureText(tempStr).height + 4;

    // Condition
    ctx.setFont(FONT.section);
    var desc = weatherDesc(s.current.code);
    centerText(ctx, desc, y, W);
    y += ctx.measureText(desc).height + GAP * 2;

    // Details row
    ctx.setFont(FONT.body);
    var left = 'Humidity ' + s.current.humidity + '%';
    var right = 'Wind ' + s.current.wind + ' mph';
    var lm = ctx.measureText(left);
    var rm = ctx.measureText(right);
    var detailsW = lm.width + GAP * 4 + rm.width;
    var dx = Math.floor((W - detailsW) / 2);
    ctx.fillText(left, dx, y);
    ctx.fillText(right, dx + lm.width + GAP * 4, y);
    y += lm.height + GAP * 2;

    // Separator
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP * 2;

    // 7-Day Forecast header
    ctx.setFont(FONT.section);
    ctx.fillText('7-DAY FORECAST', PAD, y);
    y += ctx.measureText('7').height + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP;

    // Temp range for bars
    var globalLo = 999, globalHi = -999;
    for (var i = 0; i < s.daily.length; i++) {
      if (s.daily[i].lo < globalLo) globalLo = s.daily[i].lo;
      if (s.daily[i].hi > globalHi) globalHi = s.daily[i].hi;
    }
    var tempRange = globalHi - globalLo || 1;

    ctx.setFont(FONT.body);
    var rowM = ctx.measureText('Mg');
    var rowH = rowM.height + GAP * 2;

    var maxDayW = 0;
    for (var i = 0; i < s.daily.length; i++) {
      var dw = ctx.measureText(s.daily[i].day).width;
      if (dw > maxDayW) maxDayW = dw;
    }

    ctx.setFont(FONT.small);
    var iconW = ctx.measureText('(~)').width;
    var tempColW = ctx.measureText('00 / 00').width + GAP;

    var colDay = PAD;
    var colIcon = colDay + maxDayW + GAP;
    var barX = colIcon + iconW + GAP * 2;
    var barEnd = W - PAD - tempColW - GAP;
    var barW = barEnd - barX;

    for (var i = 0; i < s.daily.length; i++) {
      var f = s.daily[i];
      var ry = y + i * rowH;
      if (ry + rowH > H - GAP) break;

      // Day name
      ctx.setFont(FONT.body);
      var dayM = ctx.measureText(f.day);
      ctx.fillText(f.day, colDay, ry + Math.floor((rowH - dayM.height) / 2));

      // Small icon
      ctx.setFont(FONT.small);
      var ic = smallIcon(f.code);
      var icM = ctx.measureText(ic);
      ctx.fillText(ic, colIcon, ry + Math.floor((rowH - icM.height) / 2));

      // Temperature bar
      var loFrac = (f.lo - globalLo) / tempRange;
      var hiFrac = (f.hi - globalLo) / tempRange;
      var loX = barX + Math.floor(barW * loFrac);
      var hiX = barX + Math.floor(barW * hiFrac);
      var barYPos = ry + Math.floor(rowH / 2) - 2;

      ctx.setColor('#CCCCCC');
      ctx.fillRect(barX, barYPos + 1, barW, 2);
      ctx.setColor('#000000');
      ctx.fillRect(loX, barYPos, hiX - loX, 4);

      // Temps right-aligned
      ctx.setFont(FONT.small);
      var tempLabel = f.lo + ' / ' + f.hi;
      var tlm = ctx.measureText(tempLabel);
      ctx.fillText(tempLabel, W - PAD - tlm.width, ry + Math.floor((rowH - tlm.height) / 2));

      // Row separator
      if (i < s.daily.length - 1) {
        ctx.setColor('#CCCCCC');
        ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
        ctx.setColor('#000000');
      }
    }

    // Refresh hint
    ctx.setFont(FONT.small);
    var hint = s.loading ? 'Updating...' : 'Press R to refresh';
    var hm = ctx.measureText(hint);
    ctx.setColor('#888888');
    ctx.fillText(hint, Math.floor((W - hm.width) / 2), H - PAD - hm.height);
    ctx.setColor('#000000');
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var r = Math.floor(Math.min(w, h) * 0.16);
    ctx.fillCircle(cx, cy, r);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, r - 3);
    ctx.setColor('#000000');
    ctx.fillCircle(cx, cy, 3);
    var rl = Math.floor(Math.min(w, h) * 0.12);
    var ro = r + 3;
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4;
      var cos = Math.cos(a), sin = Math.sin(a);
      var x1 = cx + Math.floor(cos * ro), y1 = cy + Math.floor(sin * ro);
      var x2 = cx + Math.floor(cos * (ro + rl)), y2 = cy + Math.floor(sin * (ro + rl));
      ctx.drawLine(x1, y1, x2, y2);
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
