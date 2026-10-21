// Compact 7-day forecast widget. Self-contained: detects location via IP,
// fetches from open-meteo, refreshes every 10 min. Renders responsively
// based on env.w/env.h — works as a dashboard tile or larger embed.

var _inflight = false;

// Process-scoped (NOT persisted) so location re-detects each launch / hot reload.
var _locDetected = false;

function fetchWeather(env) {
  var s = env.state;
  if (_inflight) return;
  if (!s.lat || !s.lon) return;
  var now = Date.now();
  if (s.lastFetch && now - s.lastFetch < 600000 && s.daily) return;
  _inflight = true;
  var url = 'https://api.open-meteo.com/v1/forecast'
    + '?latitude=' + s.lat + '&longitude=' + s.lon
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min'
    + '&temperature_unit=fahrenheit&timezone=auto&forecast_days=7';
  env.http(url, {}, function(res) {
    _inflight = false;
    if (res.error || !res.json || !res.json.daily) {
      s.error = res.error || 'API error';
      return;
    }
    var d = res.json.daily;
    var days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    s.daily = [];
    for (var i = 0; i < d.time.length; i++) {
      var date = new Date(d.time[i] + 'T12:00:00');
      s.daily.push({
        day: i === 0 ? 'Today' : days[date.getDay()],
        hi: Math.round(d.temperature_2m_max[i]),
        lo: Math.round(d.temperature_2m_min[i]),
        code: d.weather_code[i]
      });
    }
    s.lastFetch = Date.now();
    s.error = null;
  });
}

function applyFix(env, lat, lon, name) {
  var s = env.state;
  s.lat = lat;
  s.lon = lon;
  if (name) s.name = name;
  s.lastFetch = 0;
  fetchWeather(env);
}

function detectLocation(env) {
  if (_locDetected) return;
  _locDetected = true;

  // Best-effort IP geo refinement (defaults are already seeded at init).
  // HTTP is blocked on Android by default; use HTTPS-capable providers.
  function ipFallback() {
    env.http('https://ipapi.co/json/', {}, function(res) {
      if (res.json && res.json.latitude != null && res.json.longitude != null) {
        applyFix(env, res.json.latitude, res.json.longitude, res.json.city || 'My Location');
      }
    });
  }

  // Name the GPS fix by reverse-geocoding the real coordinates (ip-api's city is
  // the ISP egress, e.g. "Chelsea" while you're in Cambridge).
  function labelFromCoords(lat, lon) {
    var url = 'https://nominatim.openstreetmap.org/reverse?lat=' + lat + '&lon=' + lon
      + '&format=json&zoom=12&addressdetails=1';
    env.http(url, { headers: { 'User-Agent': 'vibe-os-weather/1.0' } }, function(res) {
      if (!res.json) return;
      var a = res.json.address || {};
      var name = a.city || a.town || a.village || a.municipality || a.suburb
        || a.county || res.json.name;
      if (name) env.state.name = name;
    });
  }

  // Prefer the device's real GPS fix (shared location provider, same path the
  // map app uses) and fall back to IP geolocation only when no fix is available.
  var prov;
  try { prov = require('location'); } catch (e) { prov = null; }
  if (!prov || !prov.get) { ipFallback(); return; }

  // Last-known first for an instant value, then actively request a live fix and
  // upgrade to it when it lands (getLastKnownLocation can be hours stale).
  var gotLastKnown = false;
  Promise.resolve(prov.get(env)).then(function(r) {
    if (r && typeof r.lat === 'number' && typeof r.lng === 'number') {
      gotLastKnown = true;
      applyFix(env, r.lat, r.lng, null);
      labelFromCoords(r.lat, r.lng);
    }
  }, function() {});

  if (prov.getFresh) {
    Promise.resolve(prov.getFresh(env)).then(function(r) {
      if (r && typeof r.lat === 'number' && typeof r.lng === 'number') {
        applyFix(env, r.lat, r.lng, null);
        labelFromCoords(r.lat, r.lng);
      } else if (!gotLastKnown) {
        ipFallback();
      }
    }, function() { if (!gotLastKnown) ipFallback(); });
  }
}

// Compact glyph for a weather code, drawn in a (sz x sz) box at (x, y).
function drawWxGlyph(ctx, x, y, sz, code) {
  var cx = x + Math.floor(sz / 2), cy = y + Math.floor(sz / 2);
  ctx.setColor('#000000');
  if (code <= 1) {
    var r = Math.floor(sz * 0.22);
    ctx.fillCircle(cx, cy, r);
    ctx.setLineWidth(2);
    for (var i = 0; i < 8; i++) {
      var a = i * Math.PI / 4;
      ctx.drawLine(
        cx + Math.floor(Math.cos(a) * (r + 2)),
        cy + Math.floor(Math.sin(a) * (r + 2)),
        cx + Math.floor(Math.cos(a) * (r + 5)),
        cy + Math.floor(Math.sin(a) * (r + 5))
      );
    }
    ctx.setLineWidth(1);
  } else if (code === 2) {
    var r = Math.floor(sz * 0.16);
    ctx.fillCircle(cx - 4, cy - 2, r);
    ctx.setColor('#FFFFFF'); ctx.fillCircle(cx - 4, cy - 2, r - 2); ctx.setColor('#000000');
    var cr = Math.floor(sz * 0.18);
    ctx.fillCircle(cx + 2, cy + 1, cr);
    ctx.fillCircle(cx + 7, cy - 1, cr - 1);
    ctx.fillRect(cx, cy + 1, 12, cr);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx + 2, cy + 1, cr - 2);
    ctx.fillCircle(cx + 7, cy - 1, cr - 3);
    ctx.fillRect(cx + 1, cy + 2, 10, cr - 2);
    ctx.setColor('#000000');
  } else if (code === 3) {
    var cr = Math.floor(sz * 0.2);
    ctx.fillCircle(cx - 4, cy, cr);
    ctx.fillCircle(cx + 3, cy - 2, cr + 1);
    ctx.fillRect(cx - 5, cy, 14, cr);
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx - 4, cy, cr - 2);
    ctx.fillCircle(cx + 3, cy - 2, cr - 1);
    ctx.fillRect(cx - 3, cy, 10, cr - 2);
    ctx.setColor('#000000');
  } else if (code >= 45 && code <= 48) {
    for (var i = 0; i < 4; i++) {
      var w = Math.floor(sz * 0.5) - (i % 2 === 0 ? 0 : Math.floor(sz * 0.1));
      ctx.fillRect(cx - Math.floor(w / 2) + (i % 2 === 0 ? 0 : 3), cy - 6 + i * 4, w, 2);
    }
  } else if (code >= 51 && code <= 67 || code >= 80 && code <= 82) {
    var cr = Math.floor(sz * 0.16);
    ctx.fillCircle(cx - 3, cy - 4, cr);
    ctx.fillCircle(cx + 3, cy - 6, cr + 1);
    ctx.fillRect(cx - 5, cy - 4, 12, cr);
    ctx.setColor('#FFFFFF'); ctx.fillRect(cx - 4, cy - 4, 10, cr - 1); ctx.setColor('#000000');
    ctx.setLineWidth(2);
    ctx.drawLine(cx - 3, cy + 1, cx - 4, cy + 5);
    ctx.drawLine(cx + 1, cy + 1, cx, cy + 5);
    ctx.drawLine(cx + 5, cy + 1, cx + 4, cy + 5);
    ctx.setLineWidth(1);
  } else if (code >= 71 && code <= 77 || code >= 85 && code <= 86) {
    var cr = Math.floor(sz * 0.16);
    ctx.fillCircle(cx - 3, cy - 4, cr);
    ctx.fillCircle(cx + 3, cy - 6, cr + 1);
    ctx.fillRect(cx - 5, cy - 4, 12, cr);
    ctx.setColor('#FFFFFF'); ctx.fillRect(cx - 4, cy - 4, 10, cr - 1); ctx.setColor('#000000');
    ctx.fillCircle(cx - 3, cy + 3, 1);
    ctx.fillCircle(cx + 1, cy + 5, 1);
    ctx.fillCircle(cx + 5, cy + 3, 1);
  } else if (code >= 95) {
    var cr = Math.floor(sz * 0.16);
    ctx.fillCircle(cx - 3, cy - 4, cr);
    ctx.fillCircle(cx + 3, cy - 6, cr + 1);
    ctx.fillRect(cx - 5, cy - 4, 12, cr);
    ctx.setColor('#FFFFFF'); ctx.fillRect(cx - 4, cy - 4, 10, cr - 1); ctx.setColor('#000000');
    ctx.setLineWidth(2);
    ctx.drawLine(cx + 2, cy + 1, cx - 1, cy + 4);
    ctx.drawLine(cx - 1, cy + 4, cx + 3, cy + 4);
    ctx.drawLine(cx + 3, cy + 4, cx, cy + 7);
    ctx.setLineWidth(1);
  } else {
    var cr = Math.floor(sz * 0.2);
    ctx.fillCircle(cx - 3, cy, cr);
    ctx.fillCircle(cx + 3, cy - 2, cr + 1);
    ctx.fillRect(cx - 5, cy, 12, cr);
  }
}

module.exports = {
  name: 'display.weather_week',
  params: {},

  init(env) {
    var s = env.state;
    // Default to San Francisco so the widget renders even when IP geo fails
    // (it commonly does on first-boot devices). The HTTP refinement in
    // detectLocation() upgrades to the real location when it succeeds.
    if (!s.lat) { s.lat = 37.7749; s.lon = -122.4194; s.name = 'San Francisco'; }
    s._locDetected = false;
    env.timer(60000);
  },

  render(ctx, env) {
    var W = env.w, H = env.h, s = env.state;

    detectLocation(env);
    fetchWeather(env);

    ctx.clear('#FFFFFF'); ctx.setColor('#000000');

    var pad = isEmbedded && isEmbedded(env) ? GAP : PAD;
    var y = pad;

    // Header: title + city, single line if room else stacked
    // Round 4: the section label is the only caps (drawCaps tracks it).
    var title = 'This week';
    var titleM = { width: capsWidth(ctx, env, title), height: textHeight(ctx) };
    drawCaps(ctx, env, title, pad, y);

    if (s.name) {
      ctx.setFont(FONT.small);
      var nm = ctx.measureText(s.name);
      if (pad + titleM.width + GAP + nm.width <= W - pad) {
        ctx.fillText(s.name, W - pad - nm.width, y + (titleM.height - nm.height));
      } else {
        y += titleM.height + 2;
        ctx.fillText(s.name, pad, y);
        titleM.height = nm.height;
      }
    }
    y += titleM.height + GAP;

    if (!s.daily) {
      ctx.setFont(FONT.body);
      centerText(ctx, s.error || 'Loading...', y + 20, W);
      return;
    }

    // Compute global temp range for the bar chart
    var gLo = 999, gHi = -999;
    for (var i = 0; i < s.daily.length; i++) {
      if (s.daily[i].lo < gLo) gLo = s.daily[i].lo;
      if (s.daily[i].hi > gHi) gHi = s.daily[i].hi;
    }
    var tRange = gHi - gLo || 1;

    // Size rows to fill remaining height
    var availH = H - y - pad;
    var n = Math.min(s.daily.length, 7);
    var rowH = Math.floor(availH / n);
    if (rowH < 22) rowH = 22;
    if (rowH > 44) rowH = 44;

    var iconSz = Math.min(rowH - 4, 28);

    // Pick body font; use small if cramped
    var bodyFont = rowH >= 30 ? FONT.body : FONT.small;
    ctx.setFont(bodyFont);
    var dayW = 0;
    for (var i = 0; i < n; i++) {
      var dw = ctx.measureText(s.daily[i].day).width;
      if (dw > dayW) dayW = dw;
    }
    var tempStr = '00/00';
    ctx.setFont(bodyFont, 'bold');
    var tempW = ctx.measureText(tempStr).width;
    ctx.setFont(bodyFont);

    var colDay = pad;
    var colIcon = colDay + dayW + GAP;
    var colBarL = colIcon + iconSz + GAP;
    var colTemp = W - pad - tempW;
    var barW = colTemp - GAP - colBarL;

    for (var i = 0; i < n; i++) {
      var f = s.daily[i];
      var ry = y + i * rowH;
      if (ry + rowH > H - pad) break;

      ctx.setFont(bodyFont);
      var dm = ctx.measureText(f.day);
      ctx.fillText(f.day, colDay, ry + Math.floor((rowH - dm.height) / 2));

      drawWxGlyph(ctx, colIcon, ry + Math.floor((rowH - iconSz) / 2), iconSz, f.code);

      if (barW > 30) {
        var trackY = ry + Math.floor(rowH / 2);
        for (var sx = colBarL; sx < colBarL + barW; sx += 4) ctx.fillRect(sx, trackY, 2, 2);
        var lF = (f.lo - gLo) / tRange, hF = (f.hi - gLo) / tRange;
        var lX = colBarL + Math.floor(barW * lF);
        var hX = colBarL + Math.floor(barW * hF);
        ctx.fillRect(lX, trackY - 3, Math.max(hX - lX, 6), 6);
      }

      ctx.setFont(bodyFont, 'bold');
      var tl = f.lo + '/' + f.hi;
      var tlm = ctx.measureText(tl);
      ctx.fillText(tl, W - pad - tlm.width, ry + Math.floor((rowH - tlm.height) / 2));
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
