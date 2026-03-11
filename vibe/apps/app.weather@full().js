// --- Weather data helpers ---
var _inflight = {};

function fetchForCity(env, idx) {
  var s = env.state;
  var c = s.cities[idx];
  if (!c || _inflight[idx]) return;
  var now = Date.now();
  if (c.lastFetch && now - c.lastFetch < 600000 && c.current) return;
  _inflight[idx] = true;
  var url = 'https://api.open-meteo.com/v1/forecast'
    + '?latitude=' + c.lat + '&longitude=' + c.lon
    + '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m'
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min'
    + '&temperature_unit=fahrenheit&wind_speed_unit=mph'
    + '&timezone=auto&forecast_days=7';
  env.http(url, {}, function(res) {
    _inflight[idx] = false;
    if (res.error || !res.json || !res.json.current) {
      c.error = res.error || 'API error';
      return;
    }
    var d = res.json;
    c.current = {
      temp: Math.round(d.current.temperature_2m),
      humidity: Math.round(d.current.relative_humidity_2m),
      wind: Math.round(d.current.wind_speed_10m),
      code: d.current.weather_code
    };
    c.daily = [];
    var days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    for (var i = 0; i < d.daily.time.length; i++) {
      var date = new Date(d.daily.time[i] + 'T12:00:00');
      c.daily.push({
        day: i === 0 ? 'Today' : days[date.getDay()],
        hi: Math.round(d.daily.temperature_2m_max[i]),
        lo: Math.round(d.daily.temperature_2m_min[i]),
        code: d.daily.weather_code[i]
      });
    }
    c.lastFetch = Date.now();
    c.error = null;
  });
}

function detectLocation(env) {
  var s = env.state;
  if (s._locDetected) return;
  s._locDetected = true;
  env.http('http://ip-api.com/json/?fields=city,lat,lon', {}, function(res) {
    if (res.json && res.json.lat && res.json.lon) {
      var c = s.cities[0];
      c.lat = res.json.lat;
      c.lon = res.json.lon;
      c.name = res.json.city || 'My Location';
      c.isLocal = true;
      c.lastFetch = 0;
      c.current = null;
      c.daily = null;
      fetchForCity(env, 0);
    }
  });
}

function searchCity(env, query) {
  var s = env.state;
  s.searchResults = [];
  s.searching = true;
  var url = 'https://geocoding-api.open-meteo.com/v1/search?name='
    + encodeURIComponent(query) + '&count=5&language=en&format=json';
  env.http(url, {}, function(res) {
    s.searching = false;
    if (res.json && res.json.results) {
      s.searchResults = [];
      for (var i = 0; i < res.json.results.length; i++) {
        var r = res.json.results[i];
        s.searchResults.push({
          name: r.name + (r.admin1 ? ', ' + r.admin1 : '') + (r.country ? ', ' + r.country : ''),
          lat: r.latitude, lon: r.longitude
        });
      }
    }
  });
}

// --- Vector weather icons ---
function drawSun(ctx, cx, cy, s) {
  var r = Math.floor(s * 0.22), rayIn = r + 4, rayOut = Math.floor(s * 0.44);
  ctx.setColor('#000000');
  for (var i = 0; i < 8; i++) {
    var a = i * Math.PI / 4;
    ctx.drawLine(cx + Math.floor(Math.cos(a) * rayIn), cy + Math.floor(Math.sin(a) * rayIn),
      cx + Math.floor(Math.cos(a) * rayOut), cy + Math.floor(Math.sin(a) * rayOut));
    ctx.drawLine(cx + Math.floor(Math.cos(a) * rayIn) + 1, cy + Math.floor(Math.sin(a) * rayIn),
      cx + Math.floor(Math.cos(a) * rayOut) + 1, cy + Math.floor(Math.sin(a) * rayOut));
  }
  ctx.fillCircle(cx, cy, r);
  ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, r - 3); ctx.setColor('#000000');
}
function drawCloud(ctx, cx, cy, s) {
  var bw = Math.floor(s * 0.5), bh = Math.floor(s * 0.18), baseY = cy + Math.floor(s * 0.06);
  ctx.setColor('#000000');
  ctx.fillCircle(cx - Math.floor(bw * 0.28), baseY - Math.floor(bh * 0.7), Math.floor(s * 0.18));
  ctx.fillCircle(cx + Math.floor(bw * 0.1), baseY - Math.floor(bh * 1.3), Math.floor(s * 0.22));
  ctx.fillCircle(cx + Math.floor(bw * 0.32), baseY - Math.floor(bh * 0.5), Math.floor(s * 0.15));
  ctx.fillRect(cx - Math.floor(bw * 0.45), baseY - bh, Math.floor(bw * 0.9), bh * 2);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(cx - Math.floor(bw * 0.28), baseY - Math.floor(bh * 0.7), Math.floor(s * 0.15));
  ctx.fillCircle(cx + Math.floor(bw * 0.1), baseY - Math.floor(bh * 1.3), Math.floor(s * 0.19));
  ctx.fillCircle(cx + Math.floor(bw * 0.32), baseY - Math.floor(bh * 0.5), Math.floor(s * 0.12));
  ctx.fillRect(cx - Math.floor(bw * 0.42), baseY - bh + 3, Math.floor(bw * 0.84), bh * 2 - 6);
  ctx.setColor('#000000');
}
function drawPartlyCloudy(ctx, cx, cy, s) {
  drawSun(ctx, cx - Math.floor(s * 0.12), cy - Math.floor(s * 0.12), Math.floor(s * 0.6));
  drawCloud(ctx, cx + Math.floor(s * 0.08), cy + Math.floor(s * 0.08), Math.floor(s * 0.8));
}
function drawRainDrops(ctx, cx, cy, s, count) {
  var startX = cx - Math.floor(s * 0.2), gap = Math.floor(s * 0.4 / (count - 1));
  for (var i = 0; i < count; i++) {
    var dx = startX + i * gap, dropY = cy + Math.floor(s * 0.22);
    ctx.drawLine(dx, dropY, dx - 3, dropY + Math.floor(s * 0.12));
    ctx.drawLine(dx + 1, dropY, dx - 2, dropY + Math.floor(s * 0.12));
  }
}
function drawSnowflakes(ctx, cx, cy, s, count) {
  var startX = cx - Math.floor(s * 0.2), gap = Math.floor(s * 0.4 / (count - 1));
  for (var i = 0; i < count; i++) {
    var dx = startX + i * gap, dropY = cy + Math.floor(s * 0.28), r = 2;
    ctx.drawLine(dx - r, dropY, dx + r, dropY); ctx.drawLine(dx, dropY - r, dx, dropY + r);
    ctx.drawLine(dx - r, dropY - r, dx + r, dropY + r); ctx.drawLine(dx - r, dropY + r, dx + r, dropY - r);
  }
}
function drawFog(ctx, cx, cy, s) {
  var w = Math.floor(s * 0.5), startY = cy - Math.floor(s * 0.12);
  for (var i = 0; i < 4; i++) {
    var ly = startY + i * Math.floor(s * 0.09);
    var lw = w - (i % 2 === 0 ? 0 : Math.floor(s * 0.08));
    ctx.fillRect(cx - Math.floor(lw / 2) + (i % 2 === 0 ? 0 : Math.floor(s * 0.04)), ly, lw, 2);
  }
}
function drawLightning(ctx, cx, cy, s) {
  var x = cx, y1 = cy + Math.floor(s * 0.12), y2 = y1 + Math.floor(s * 0.22);
  ctx.drawLine(x, y1, x - 4, y1 + 6); ctx.drawLine(x - 4, y1 + 6, x + 2, y1 + 8); ctx.drawLine(x + 2, y1 + 8, x - 3, y2);
  ctx.drawLine(x + 1, y1, x - 3, y1 + 6); ctx.drawLine(x - 3, y1 + 6, x + 3, y1 + 8); ctx.drawLine(x + 3, y1 + 8, x - 2, y2);
}

function drawWeatherIcon(ctx, cx, cy, s, code) {
  ctx.setColor('#000000');
  if (code <= 1) drawSun(ctx, cx, cy, s);
  else if (code === 2) drawPartlyCloudy(ctx, cx, cy, s);
  else if (code === 3) drawCloud(ctx, cx, cy, s);
  else if (code >= 45 && code <= 48) { drawCloud(ctx, cx, cy - Math.floor(s * 0.08), s); drawFog(ctx, cx, cy + Math.floor(s * 0.18), s); }
  else if (code >= 51 && code <= 57) { drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s); drawRainDrops(ctx, cx, cy + Math.floor(s * 0.1), s, 2); }
  else if (code >= 61 && code <= 67 || code >= 80 && code <= 82) { drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s); drawRainDrops(ctx, cx, cy + Math.floor(s * 0.1), s, 4); }
  else if (code >= 71 && code <= 77 || code >= 85 && code <= 86) { drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s); drawSnowflakes(ctx, cx, cy + Math.floor(s * 0.1), s, 3); }
  else if (code >= 95) { drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s); drawLightning(ctx, cx, cy + Math.floor(s * 0.05), s); }
  else drawCloud(ctx, cx, cy, s);
  ctx.setColor('#000000');
}

function drawSmallIcon(ctx, x, y, sz, code) {
  var cx = x + Math.floor(sz / 2), cy = y + Math.floor(sz / 2);
  ctx.setColor('#000000');
  if (code <= 1) {
    var r = Math.floor(sz * 0.2);
    ctx.fillCircle(cx, cy, r); ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, r - 2); ctx.setColor('#000000');
    for (var i = 0; i < 8; i++) { var a = i * Math.PI / 4;
      ctx.drawLine(cx + Math.floor(Math.cos(a) * (r + 1)), cy + Math.floor(Math.sin(a) * (r + 1)),
        cx + Math.floor(Math.cos(a) * (r + 4)), cy + Math.floor(Math.sin(a) * (r + 4))); }
  } else if (code <= 3) {
    var cr = Math.floor(sz * 0.18);
    ctx.fillCircle(cx - 2, cy - 1, cr); ctx.fillCircle(cx + 3, cy - 3, cr + 1); ctx.fillRect(cx - 4, cy, 13, cr);
    ctx.setColor('#FFFFFF'); ctx.fillCircle(cx - 2, cy - 1, cr - 2); ctx.fillCircle(cx + 3, cy - 3, cr - 1); ctx.fillRect(cx - 2, cy, 10, cr - 2); ctx.setColor('#000000');
  } else if (code >= 45 && code <= 48) {
    for (var i = 0; i < 3; i++) ctx.fillRect(cx - 6, cy - 3 + i * 4, 12 - (i % 2) * 3, 2);
  } else if (code >= 51 && code <= 67 || code >= 80 && code <= 82) {
    var cr = Math.floor(sz * 0.14);
    ctx.fillCircle(cx - 1, cy - 3, cr); ctx.fillCircle(cx + 3, cy - 5, cr + 1); ctx.fillRect(cx - 3, cy - 3, 10, cr);
    ctx.setColor('#FFFFFF'); ctx.fillRect(cx - 2, cy - 3, 8, cr - 1); ctx.setColor('#000000');
    ctx.drawLine(cx - 2, cy + 2, cx - 3, cy + 5); ctx.drawLine(cx + 3, cy + 2, cx + 2, cy + 5);
  } else if (code >= 71 && code <= 77 || code >= 85 && code <= 86) {
    var cr = Math.floor(sz * 0.14);
    ctx.fillCircle(cx - 1, cy - 3, cr); ctx.fillCircle(cx + 3, cy - 5, cr + 1); ctx.fillRect(cx - 3, cy - 3, 10, cr);
    ctx.setColor('#FFFFFF'); ctx.fillRect(cx - 2, cy - 3, 8, cr - 1); ctx.setColor('#000000');
    ctx.fillCircle(cx - 2, cy + 4, 1); ctx.fillCircle(cx + 3, cy + 3, 1);
  } else if (code >= 95) {
    var cr = Math.floor(sz * 0.14);
    ctx.fillCircle(cx - 1, cy - 3, cr); ctx.fillCircle(cx + 3, cy - 5, cr + 1); ctx.fillRect(cx - 3, cy - 3, 10, cr);
    ctx.setColor('#FFFFFF'); ctx.fillRect(cx - 2, cy - 3, 8, cr - 1); ctx.setColor('#000000');
    ctx.drawLine(cx + 1, cy + 1, cx - 1, cy + 4); ctx.drawLine(cx - 1, cy + 4, cx + 2, cy + 4); ctx.drawLine(cx + 2, cy + 4, cx, cy + 7);
  } else {
    var cr = Math.floor(sz * 0.18);
    ctx.fillCircle(cx - 2, cy - 1, cr); ctx.fillCircle(cx + 3, cy - 3, cr + 1); ctx.fillRect(cx - 4, cy, 12, cr);
  }
  ctx.setColor('#000000');
}

function weatherDesc(code) {
  if (code === 0) return 'Clear Sky'; if (code === 1) return 'Mainly Clear';
  if (code === 2) return 'Partly Cloudy'; if (code === 3) return 'Overcast';
  if (code >= 45 && code <= 48) return 'Foggy';
  if (code >= 51 && code <= 55) return 'Drizzle'; if (code === 56 || code === 57) return 'Freezing Drizzle';
  if (code >= 61 && code <= 65) return 'Rain'; if (code === 66 || code === 67) return 'Freezing Rain';
  if (code >= 71 && code <= 75) return 'Snow'; if (code === 77) return 'Snow Grains';
  if (code >= 80 && code <= 82) return 'Rain Showers'; if (code >= 85 && code <= 86) return 'Snow Showers';
  if (code === 95) return 'Thunderstorm'; if (code >= 96) return 'Thunderstorm + Hail';
  return 'Unknown';
}

function drawPageDots(ctx, cx, y, count, active) {
  var dotR = 4, gap = 16, startX = cx - Math.floor((count - 1) * gap / 2);
  for (var i = 0; i < count; i++) {
    var dx = startX + i * gap;
    if (i === active) { ctx.setColor('#000000'); ctx.fillCircle(dx, y, dotR); }
    else { ctx.setColor('#000000'); ctx.fillCircle(dx, y, dotR); ctx.setColor('#FFFFFF'); ctx.fillCircle(dx, y, dotR - 2); }
  }
  ctx.setColor('#000000');
}

function ensureDefaults(s) {
  if (!s.cities) {
    s.cities = [
      { name: 'My Location', lat: 37.7749, lon: -122.4194, isLocal: true, current: null, daily: null, lastFetch: 0, error: null },
      { name: 'New York', lat: 40.7128, lon: -74.0060, current: null, daily: null, lastFetch: 0, error: null },
      { name: 'London', lat: 51.5074, lon: -0.1278, current: null, daily: null, lastFetch: 0, error: null }
    ];
  }
  if (s.page == null) s.page = 0;
  if (!s.view) s.view = 'weather';
  if (!s.searchBuf) s.searchBuf = '';
  if (s.page >= s.cities.length) s.page = s.cities.length - 1;
}

// --- City list view ---
function renderList(ctx, env) {
  var W = env.w, H = env.h, s = env.state;

  if (env.input.key === 'Escape' || env.input.hit === 'back_btn') { s.view = 'weather'; return; }
  if (env.input.hit === 'add_btn') { s.view = 'search'; s.searchBuf = ''; s.searchResults = []; return; }

  ctx.clear('#FFFFFF'); ctx.setColor('#000000');

  var y = PAD;
  ctx.setFont(FONT.back);
  var bp = env.input.pressed === 'back_btn';
  if (bp) { ctx.fillRect(0, 0, PAD + 120, PAD * 2 + GAP * 2); ctx.setColor('#FFFFFF'); }
  ctx.fillText('< Back', PAD, y);
  if (bp) ctx.setColor('#000000');
  env.hitZone(0, 0, PAD + 120, PAD * 2 + GAP * 2, 'back_btn');

  ctx.setFont(FONT.title);
  var ttm = ctx.measureText('CITIES');
  ctx.fillText('CITIES', Math.floor((W - ttm.width) / 2), y);
  y += ttm.height + GAP;
  ctx.fillRect(PAD, y, W - PAD * 2, RULE); y += RULE + GAP;

  // Prefetch all cities
  for (var j = 0; j < s.cities.length; j++) fetchForCity(env, j);

  var rowH = 70;
  for (var i = 0; i < s.cities.length; i++) {
    var c = s.cities[i];
    var ry = y + i * rowH;
    if (ry + rowH > H - PAD) break;
    var rowId = 'city_' + i, delId = 'del_' + i;

    if (env.input.hit === rowId) { s.page = i; s.view = 'weather'; return; }
    if (env.input.hit === delId && !c.isLocal) {
      s.cities.splice(i, 1);
      if (s.page >= s.cities.length) s.page = s.cities.length - 1;
      return;
    }

    var pressed = env.input.pressed === rowId;
    if (pressed) { ctx.fillRect(PAD, ry, W - PAD * 2, rowH); ctx.setColor('#FFFFFF'); }

    ctx.setFont(FONT.title);
    var label = c.name;
    var lm = ctx.measureText(label);
    ctx.fillText(label, PAD + GAP, ry + Math.floor((rowH - lm.height) / 2));

    if (c.current) {
      ctx.setFont(FONT.heading);
      var temp = c.current.temp + '\xB0';
      var tm = ctx.measureText(temp);
      var tempX = W - PAD - GAP - tm.width - (c.isLocal ? 0 : 40);
      ctx.fillText(temp, tempX, ry + Math.floor((rowH - tm.height) / 2));
    }

    if (pressed) ctx.setColor('#000000');
    env.hitZone(PAD, ry, W - PAD * 2 - (c.isLocal ? 0 : 40), rowH, rowId);

    if (!c.isLocal) {
      ctx.setFont(FONT.body);
      var xm = ctx.measureText('X');
      var xbx = W - PAD - GAP - xm.width;
      ctx.fillText('X', xbx, ry + Math.floor((rowH - xm.height) / 2));
      env.hitZone(xbx - 16, ry, xm.width + 32, rowH, delId);
    }

    ctx.setColor('#CCCCCC'); ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1); ctx.setColor('#000000');
  }

  // Add City button at bottom
  ctx.setFont(FONT.body);
  var addY = y + s.cities.length * rowH + GAP * 2;
  drawButton(ctx, env, '+ Add City', Math.floor((W - 180) / 2), addY, 180, 48, 'add_btn');
}

// --- Search view ---
function renderSearch(ctx, env) {
  var W = env.w, H = env.h, s = env.state;

  if (env.input.key === 'Escape' || env.input.hit === 'back_btn') { s.view = 'list'; return; }

  if (env.input.key === 'Backspace') { s.searchBuf = s.searchBuf.substring(0, s.searchBuf.length - 1); }
  else if (env.input.key === 'Enter' && s.searchBuf.length > 0) { searchCity(env, s.searchBuf); }
  else if (env.input.text && env.input.text.length === 1) { s.searchBuf += env.input.text; }

  for (var i = 0; i < (s.searchResults ? s.searchResults.length : 0); i++) {
    if (env.input.hit === 'result_' + i) {
      var r = s.searchResults[i];
      s.cities.push({ name: r.name, lat: r.lat, lon: r.lon, current: null, daily: null, lastFetch: 0, error: null });
      s.page = s.cities.length - 1;
      s.view = 'weather';
      return;
    }
  }

  ctx.clear('#FFFFFF'); ctx.setColor('#000000');

  var y = PAD;
  ctx.setFont(FONT.back);
  var bp = env.input.pressed === 'back_btn';
  if (bp) { ctx.fillRect(0, 0, PAD + 120, PAD * 2 + GAP * 2); ctx.setColor('#FFFFFF'); }
  ctx.fillText('< Back', PAD, y);
  if (bp) ctx.setColor('#000000');
  env.hitZone(0, 0, PAD + 120, PAD * 2 + GAP * 2, 'back_btn');

  ctx.setFont(FONT.title);
  var ttm = ctx.measureText('ADD CITY');
  ctx.fillText('ADD CITY', Math.floor((W - ttm.width) / 2), y);
  y += ttm.height + GAP;
  ctx.fillRect(PAD, y, W - PAD * 2, RULE); y += RULE + GAP * 2;

  drawTextField(ctx, env, s.searchBuf, PAD, y, W - PAD * 2, 36, 'search_field', { focused: true, placeholder: 'Type city name, press Enter' });
  y += 36 + GAP * 2;

  if (s.searching) { ctx.setFont(FONT.body); centerText(ctx, 'Searching...', y, W); return; }

  if (s.searchResults && s.searchResults.length > 0) {
    var rowH = 44;
    for (var i = 0; i < s.searchResults.length; i++) {
      var r = s.searchResults[i];
      var ry = y + i * rowH;
      if (ry + rowH > H - PAD) break;
      var rid = 'result_' + i;
      var pressed = env.input.pressed === rid;
      if (pressed) { ctx.fillRect(PAD, ry, W - PAD * 2, rowH); ctx.setColor('#FFFFFF'); }
      ctx.setFont(FONT.body);
      var nm = ctx.measureText(r.name);
      ctx.fillText(r.name, PAD + GAP, ry + Math.floor((rowH - nm.height) / 2));
      if (pressed) ctx.setColor('#000000');
      env.hitZone(PAD, ry, W - PAD * 2, rowH, rid);
      ctx.setColor('#CCCCCC'); ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1); ctx.setColor('#000000');
    }
  } else if (s.searchResults && s.searchResults.length === 0) {
    ctx.setFont(FONT.body); centerText(ctx, 'No results found', y + 20, W);
  }
}

// ==========================================================
export default {
  name: 'app.weather',
  params: {},

  init(env) {
    ensureDefaults(env.state);
    env.state.view = 'weather';
  },

  render(ctx, env) {
    var W = env.w, H = env.h, s = env.state;
    ensureDefaults(s);

    if (s.cities[0] && s.cities[0].isLocal) detectLocation(env);

    if (s.view === 'list') { renderList(ctx, env); return; }
    if (s.view === 'search') { renderSearch(ctx, env); return; }

    if (handleBack(env)) return;

    // --- Weather view ---
    var c = s.cities[s.page];
    if (!c) return;

    if ((env.input.key === 'ArrowLeft' || (env.input.swipe && env.input.swipe.active && env.input.swipe.dir === 'right')) && s.page > 0) { s.page--; return; }
    if ((env.input.key === 'ArrowRight' || (env.input.swipe && env.input.swipe.active && env.input.swipe.dir === 'left')) && s.page < s.cities.length - 1) { s.page++; return; }
    if (env.input.key === 'l' || env.input.hit === 'list_btn') { s.view = 'list'; return; }
    if (env.input.key === 'r') { c.lastFetch = 0; _inflight[s.page] = false; fetchForCity(env, s.page); }

    fetchForCity(env, s.page);

    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'WEATHER');

    if (!c.current || !c.daily) {
      ctx.setFont(FONT.body);
      centerText(ctx, c.error || 'Loading...', y + 40, W);
      drawPageDots(ctx, Math.floor(W / 2), H - PAD - 6, s.cities.length, s.page);
      ctx.setFont(FONT.small);
      drawButton(ctx, env, 'Cities', W - PAD - 90, H - PAD - 36, 90, 36, 'list_btn');
      return;
    }

    // City name
    ctx.setFont(FONT.section);
    centerText(ctx, c.name, y, W);
    y += ctx.measureText(c.name).height + GAP;

    // Weather icon
    var iconSize = 150;
    drawWeatherIcon(ctx, Math.floor(W / 2), y + Math.floor(iconSize / 2), iconSize, c.current.code);
    y += iconSize + GAP;

    // Temperature
    ctx.setFont(FONT.jumbo);
    var tempStr = c.current.temp + '\xB0';
    centerText(ctx, tempStr, y, W);
    y += ctx.measureText(tempStr).height + 2;

    // Condition
    ctx.setFont(FONT.section);
    centerText(ctx, weatherDesc(c.current.code), y, W);
    y += ctx.measureText('X').height + GAP;

    // Details
    ctx.setFont(FONT.body);
    var left = 'Humidity ' + c.current.humidity + '%';
    var right = 'Wind ' + c.current.wind + ' mph';
    var lm = ctx.measureText(left), rm = ctx.measureText(right);
    var dw = lm.width + GAP * 4 + rm.width;
    var dx = Math.floor((W - dw) / 2);
    ctx.fillText(left, dx, y); ctx.fillText(right, dx + lm.width + GAP * 4, y);
    y += lm.height + GAP;

    // Forecast header
    ctx.setColor('#888888');
    ctx.fillRect(PAD, y, W - PAD * 2, 1); y += 1 + GAP + 4;
    ctx.setColor('#000000');
    ctx.setFont(FONT.label);
    ctx.fillText('7-DAY FORECAST', PAD, y);
    y += ctx.measureText('7').height + GAP;

    // Temp range
    var gLo = 999, gHi = -999;
    for (var i = 0; i < c.daily.length; i++) {
      if (c.daily[i].lo < gLo) gLo = c.daily[i].lo;
      if (c.daily[i].hi > gHi) gHi = c.daily[i].hi;
    }
    var tRange = gHi - gLo || 1;

    // Dynamically size rows to fill remaining space
    var btmRes = PAD + 30;
    var availH = H - btmRes - y;
    var numDays = Math.min(c.daily.length, 7);
    var rowH = Math.floor(availH / numDays);
    if (rowH < 28) rowH = 28;
    if (rowH > 48) rowH = 48;
    var siSz = rowH - 6;

    ctx.setFont(FONT.body);
    var maxDW = 0;
    for (var i = 0; i < c.daily.length; i++) { var dw2 = ctx.measureText(c.daily[i].day).width; if (dw2 > maxDW) maxDW = dw2; }
    var tcW = ctx.measureText('00 / 00').width + GAP;
    var cD = PAD, cI = cD + maxDW + GAP, bX = cI + siSz + GAP, bE = W - PAD - tcW - GAP, bW = bE - bX;

    for (var i = 0; i < numDays; i++) {
      var f = c.daily[i], ry = y + i * rowH;
      if (ry + rowH > H - btmRes) break;
      ctx.setFont(FONT.body); ctx.setColor('#000000');
      var dm = ctx.measureText(f.day);
      ctx.fillText(f.day, cD, ry + Math.floor((rowH - dm.height) / 2));
      drawSmallIcon(ctx, cI, ry + 3, siSz, f.code);
      ctx.setColor('#CCCCCC'); ctx.fillRect(bX, ry + Math.floor(rowH / 2), bW, 2);
      ctx.setColor('#000000');
      var lF = (f.lo - gLo) / tRange, hF = (f.hi - gLo) / tRange;
      var lX = bX + Math.floor(bW * lF), hX = bX + Math.floor(bW * hF);
      ctx.fillRect(lX, ry + Math.floor(rowH / 2) - 3, Math.max(hX - lX, 6), 6);
      ctx.setFont(FONT.body);
      var tl = f.lo + ' / ' + f.hi, tlm = ctx.measureText(tl);
      ctx.fillText(tl, W - PAD - tlm.width, ry + Math.floor((rowH - tlm.height) / 2));
    }

    // Page dots + cities button
    drawPageDots(ctx, Math.floor(W / 2), H - PAD - 6, s.cities.length, s.page);
    ctx.setFont(FONT.body);
    drawButton(ctx, env, 'Cities', W - PAD - 90, H - PAD - 36, 90, 36, 'list_btn');
  },

  icon(ctx, env) {
    var w = env.w, h = env.h, cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var r = Math.floor(Math.min(w, h) * 0.16);
    ctx.fillCircle(cx, cy, r); ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, r - 3);
    ctx.setColor('#000000'); ctx.fillCircle(cx, cy, 3);
    var rl = Math.floor(Math.min(w, h) * 0.12), ro = r + 3;
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4, cos = Math.cos(a), sin = Math.sin(a);
      ctx.drawLine(cx + Math.floor(cos * ro), cy + Math.floor(sin * ro), cx + Math.floor(cos * (ro + rl)), cy + Math.floor(sin * (ro + rl)));
      if (i % 2 === 0) { ctx.drawLine(cx + Math.floor(cos * ro) + 1, cy + Math.floor(sin * ro), cx + Math.floor(cos * (ro + rl)) + 1, cy + Math.floor(sin * (ro + rl))); }
    }
  },

  destroy(env) { env.cancelTimers(); }
};
