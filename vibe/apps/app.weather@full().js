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

// --- Vector weather icons ---
// All draw centered at (cx, cy) within a box of size s

function drawSun(ctx, cx, cy, s) {
  var r = Math.floor(s * 0.22);
  var rayIn = r + 4;
  var rayOut = Math.floor(s * 0.44);
  // Rays
  ctx.setColor('#000000');
  for (var i = 0; i < 8; i++) {
    var a = i * Math.PI / 4;
    var x1 = cx + Math.floor(Math.cos(a) * rayIn);
    var y1 = cy + Math.floor(Math.sin(a) * rayIn);
    var x2 = cx + Math.floor(Math.cos(a) * rayOut);
    var y2 = cy + Math.floor(Math.sin(a) * rayOut);
    ctx.drawLine(x1, y1, x2, y2);
    ctx.drawLine(x1 + 1, y1, x2 + 1, y2);
  }
  // Sun body
  ctx.fillCircle(cx, cy, r);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(cx, cy, r - 3);
  ctx.setColor('#000000');
}

function drawCloud(ctx, cx, cy, s) {
  // Cloud made of overlapping filled circles + white interior
  var bw = Math.floor(s * 0.5);
  var bh = Math.floor(s * 0.18);
  var baseY = cy + Math.floor(s * 0.06);
  // Black outline circles
  ctx.setColor('#000000');
  ctx.fillCircle(cx - Math.floor(bw * 0.28), baseY - Math.floor(bh * 0.7), Math.floor(s * 0.18));
  ctx.fillCircle(cx + Math.floor(bw * 0.1), baseY - Math.floor(bh * 1.3), Math.floor(s * 0.22));
  ctx.fillCircle(cx + Math.floor(bw * 0.32), baseY - Math.floor(bh * 0.5), Math.floor(s * 0.15));
  // Base rectangle
  ctx.fillRect(cx - Math.floor(bw * 0.45), baseY - bh, Math.floor(bw * 0.9), bh * 2);
  // White interior
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(cx - Math.floor(bw * 0.28), baseY - Math.floor(bh * 0.7), Math.floor(s * 0.15));
  ctx.fillCircle(cx + Math.floor(bw * 0.1), baseY - Math.floor(bh * 1.3), Math.floor(s * 0.19));
  ctx.fillCircle(cx + Math.floor(bw * 0.32), baseY - Math.floor(bh * 0.5), Math.floor(s * 0.12));
  ctx.fillRect(cx - Math.floor(bw * 0.42), baseY - bh + 3, Math.floor(bw * 0.84), bh * 2 - 6);
  ctx.setColor('#000000');
}

function drawPartlyCloudy(ctx, cx, cy, s) {
  // Sun peeking from behind cloud
  drawSun(ctx, cx - Math.floor(s * 0.12), cy - Math.floor(s * 0.12), Math.floor(s * 0.6));
  drawCloud(ctx, cx + Math.floor(s * 0.08), cy + Math.floor(s * 0.08), Math.floor(s * 0.8));
}

function drawRainDrops(ctx, cx, cy, s, count) {
  var startX = cx - Math.floor(s * 0.2);
  var gap = Math.floor(s * 0.4 / (count - 1));
  var dropY = cy + Math.floor(s * 0.22);
  for (var i = 0; i < count; i++) {
    var dx = startX + i * gap;
    // Simple raindrop: short angled line
    ctx.drawLine(dx, dropY, dx - 3, dropY + Math.floor(s * 0.12));
    ctx.drawLine(dx + 1, dropY, dx - 2, dropY + Math.floor(s * 0.12));
  }
}

function drawSnowflakes(ctx, cx, cy, s, count) {
  var startX = cx - Math.floor(s * 0.2);
  var gap = Math.floor(s * 0.4 / (count - 1));
  var dropY = cy + Math.floor(s * 0.28);
  for (var i = 0; i < count; i++) {
    var dx = startX + i * gap;
    var r = 2;
    // Small asterisk
    ctx.drawLine(dx - r, dropY, dx + r, dropY);
    ctx.drawLine(dx, dropY - r, dx, dropY + r);
    ctx.drawLine(dx - r, dropY - r, dx + r, dropY + r);
    ctx.drawLine(dx - r, dropY + r, dx + r, dropY - r);
  }
}

function drawFog(ctx, cx, cy, s) {
  var w = Math.floor(s * 0.5);
  var startY = cy - Math.floor(s * 0.12);
  for (var i = 0; i < 4; i++) {
    var ly = startY + i * Math.floor(s * 0.09);
    var lw = w - (i % 2 === 0 ? 0 : Math.floor(s * 0.08));
    var lx = cx - Math.floor(lw / 2) + (i % 2 === 0 ? 0 : Math.floor(s * 0.04));
    ctx.fillRect(lx, ly, lw, 2);
  }
}

function drawLightning(ctx, cx, cy, s) {
  var x = cx;
  var y1 = cy + Math.floor(s * 0.12);
  var y2 = y1 + Math.floor(s * 0.22);
  // Zigzag bolt
  ctx.drawLine(x, y1, x - 4, y1 + 6);
  ctx.drawLine(x - 4, y1 + 6, x + 2, y1 + 8);
  ctx.drawLine(x + 2, y1 + 8, x - 3, y2);
  ctx.drawLine(x + 1, y1, x - 3, y1 + 6);
  ctx.drawLine(x - 3, y1 + 6, x + 3, y1 + 8);
  ctx.drawLine(x + 3, y1 + 8, x - 2, y2);
}

// Draw large weather icon based on WMO code
function drawWeatherIcon(ctx, cx, cy, s, code) {
  ctx.setColor('#000000');
  if (code <= 1) {
    drawSun(ctx, cx, cy, s);
  } else if (code === 2) {
    drawPartlyCloudy(ctx, cx, cy, s);
  } else if (code === 3) {
    drawCloud(ctx, cx, cy, s);
  } else if (code >= 45 && code <= 48) {
    drawCloud(ctx, cx, cy - Math.floor(s * 0.08), s);
    drawFog(ctx, cx, cy + Math.floor(s * 0.18), s);
  } else if (code >= 51 && code <= 57) {
    drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s);
    drawRainDrops(ctx, cx, cy + Math.floor(s * 0.1), s, 2);
  } else if (code >= 61 && code <= 67 || code >= 80 && code <= 82) {
    drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s);
    drawRainDrops(ctx, cx, cy + Math.floor(s * 0.1), s, 4);
  } else if (code >= 71 && code <= 77 || code >= 85 && code <= 86) {
    drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s);
    drawSnowflakes(ctx, cx, cy + Math.floor(s * 0.1), s, 3);
  } else if (code >= 95) {
    drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s);
    drawLightning(ctx, cx, cy + Math.floor(s * 0.05), s);
  } else {
    drawCloud(ctx, cx, cy, s);
  }
  ctx.setColor('#000000');
}

// Draw small icon for forecast row (inline, 20x20ish)
function drawSmallIcon(ctx, x, y, sz, code) {
  var cx = x + Math.floor(sz / 2);
  var cy = y + Math.floor(sz / 2);
  ctx.setColor('#000000');
  if (code <= 1) {
    // Small sun
    var r = Math.floor(sz * 0.2);
    ctx.fillCircle(cx, cy, r);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, r - 2);
    ctx.setColor('#000000');
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4;
      ctx.drawLine(
        cx + Math.floor(Math.cos(a) * (r + 1)), cy + Math.floor(Math.sin(a) * (r + 1)),
        cx + Math.floor(Math.cos(a) * (r + 4)), cy + Math.floor(Math.sin(a) * (r + 4))
      );
    }
  } else if (code <= 3) {
    // Small cloud
    var cr = Math.floor(sz * 0.18);
    ctx.fillCircle(cx - 2, cy - 1, cr);
    ctx.fillCircle(cx + 3, cy - 3, cr + 1);
    ctx.fillCircle(cx + 6, cy, cr - 1);
    ctx.fillRect(cx - 4, cy, 13, cr);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx - 2, cy - 1, cr - 2);
    ctx.fillCircle(cx + 3, cy - 3, cr - 1);
    ctx.fillRect(cx - 2, cy, 10, cr - 2);
    ctx.setColor('#000000');
  } else if (code >= 45 && code <= 48) {
    // Small fog lines
    for (var i = 0; i < 3; i++) {
      var ly = cy - 3 + i * 4;
      ctx.fillRect(cx - 6, ly, 12 - (i % 2) * 3, 2);
    }
  } else if (code >= 51 && code <= 67 || code >= 80 && code <= 82) {
    // Small cloud + drops
    var cr = Math.floor(sz * 0.14);
    ctx.fillCircle(cx - 1, cy - 3, cr);
    ctx.fillCircle(cx + 3, cy - 5, cr + 1);
    ctx.fillRect(cx - 3, cy - 3, 10, cr);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(cx - 2, cy - 3, 8, cr - 1);
    ctx.setColor('#000000');
    // Drops
    ctx.drawLine(cx - 2, cy + 2, cx - 3, cy + 5);
    ctx.drawLine(cx + 3, cy + 2, cx + 2, cy + 5);
  } else if (code >= 71 && code <= 77 || code >= 85 && code <= 86) {
    // Small cloud + snow dots
    var cr = Math.floor(sz * 0.14);
    ctx.fillCircle(cx - 1, cy - 3, cr);
    ctx.fillCircle(cx + 3, cy - 5, cr + 1);
    ctx.fillRect(cx - 3, cy - 3, 10, cr);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(cx - 2, cy - 3, 8, cr - 1);
    ctx.setColor('#000000');
    ctx.fillCircle(cx - 2, cy + 4, 1);
    ctx.fillCircle(cx + 3, cy + 3, 1);
  } else if (code >= 95) {
    // Small cloud + bolt
    var cr = Math.floor(sz * 0.14);
    ctx.fillCircle(cx - 1, cy - 3, cr);
    ctx.fillCircle(cx + 3, cy - 5, cr + 1);
    ctx.fillRect(cx - 3, cy - 3, 10, cr);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(cx - 2, cy - 3, 8, cr - 1);
    ctx.setColor('#000000');
    ctx.drawLine(cx + 1, cy + 1, cx - 1, cy + 4);
    ctx.drawLine(cx - 1, cy + 4, cx + 2, cy + 4);
    ctx.drawLine(cx + 2, cy + 4, cx, cy + 7);
  } else {
    // Default cloud
    var cr = Math.floor(sz * 0.18);
    ctx.fillCircle(cx - 2, cy - 1, cr);
    ctx.fillCircle(cx + 3, cy - 3, cr + 1);
    ctx.fillRect(cx - 4, cy, 12, cr);
  }
  ctx.setColor('#000000');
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
    // Reset transient flags that may be stale from persisted state
    if (s.current && s.daily) s.loading = false;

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
    y += ctx.measureText(s.city).height + GAP;

    // Vector weather icon
    var iconSize = 100;
    drawWeatherIcon(ctx, Math.floor(W / 2), y + Math.floor(iconSize / 2), iconSize, s.current.code);
    y += iconSize + GAP;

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
    var smallIconSz = rowH - 4;

    var maxDayW = 0;
    for (var i = 0; i < s.daily.length; i++) {
      var dw = ctx.measureText(s.daily[i].day).width;
      if (dw > maxDayW) maxDayW = dw;
    }

    ctx.setFont(FONT.small);
    var tempColW = ctx.measureText('00 / 00').width + GAP;

    var colDay = PAD;
    var colIcon = colDay + maxDayW + GAP;
    var barX = colIcon + smallIconSz + GAP * 2;
    var barEnd = W - PAD - tempColW - GAP;
    var barW = barEnd - barX;

    for (var i = 0; i < s.daily.length; i++) {
      var f = s.daily[i];
      var ry = y + i * rowH;
      if (ry + rowH > H - PAD) break;

      // Day name
      ctx.setFont(FONT.body);
      ctx.setColor('#000000');
      var dayM = ctx.measureText(f.day);
      ctx.fillText(f.day, colDay, ry + Math.floor((rowH - dayM.height) / 2));

      // Small vector icon
      drawSmallIcon(ctx, colIcon, ry + 2, smallIconSz, f.code);

      // Temperature bar
      ctx.setColor('#000000');
      var loFrac = (f.lo - globalLo) / tempRange;
      var hiFrac = (f.hi - globalLo) / tempRange;
      var loX = barX + Math.floor(barW * loFrac);
      var hiX = barX + Math.floor(barW * hiFrac);
      var barYPos = ry + Math.floor(rowH / 2) - 2;

      ctx.setColor('#CCCCCC');
      ctx.fillRect(barX, barYPos + 1, barW, 2);
      ctx.setColor('#000000');
      ctx.fillRect(loX, barYPos, Math.max(hiX - loX, 4), 4);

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
