// --- Weather data helpers ---
// Cities: just "My Location" on first run (where the host can locate itself),
// otherwise an empty list with an Add city prompt. No hardcoded home cities.
// Keyed by object, not index: every instance of this widget (the home
// singleton, a copy embedded in modal_host) shares these module vars.
var _inflight = new WeakMap();  // city object -> true while its fetch runs

// Process-scoped (NOT persisted): re-detect the current location on every app
// launch / hot reload. Persisting this in env.state froze "My Location" on the
// first-ever (often IP) fix and never refreshed when the device moved.
var LOC_TIMEOUT_MS = 10000;
var PERM_WAIT_MS = 15000;
var _locState = new WeakMap();  // state object -> per-launch detection state

function fetchForCity(env, idx, st) {
  var s = st || env.state;
  var c = s.cities[idx];
  if (!c || _inflight.get(c)) return;
  if (c.lat == null || c.lon == null) return;  // My Location before its first fix
  var now = Date.now();
  if (c.lastFetch && now - c.lastFetch < 600000 && c.current && c.unit === 'C' && c.current.feels != null && c.hourly && c.hourly.length >= HOURS && c.sun) return;
  // Host says there is no network: show the offline line instead of firing a
  // request that can only fail.
  if (netUnavailable(env)) { c.error = NET_OFFLINE_MSG; c.errorDetail = null; return; }
  _inflight.set(c, true);
  // Remember the coords this request is for. "My Location" can be re-homed by an
  // async GPS fix while a fetch (started with the previous/default coords) is
  // still in flight; without this guard that stale response lands on the new
  // coords and its lastFetch satisfies the cache check, freezing wrong data.
  var fetchLat = c.lat, fetchLon = c.lon;
  var url = 'https://api.open-meteo.com/v1/forecast'
    + '?latitude=' + c.lat + '&longitude=' + c.lon
    + '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,apparent_temperature'
    + '&hourly=temperature_2m,weather_code,precipitation_probability'
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset'
    + '&temperature_unit=celsius&wind_speed_unit=kmh'
    + '&timezone=auto&forecast_days=7';
  env.http(url, {}, function(res) {
    _inflight.delete(c);
    // Coords changed under us (re-homed mid-flight): discard, leave state clean
    // (current/lastFetch untouched from the reset) so the next render refetches.
    if (c.lat !== fetchLat || c.lon !== fetchLon) return;
    if (res.error || !res.json || !res.json.current) {
      // Never put a raw curl exit code on screen: on a tethered Kindle it is
      // the normal state, not a fault the user can act on.
      c.error = isNetError(res) ? netErrorText(res, env) : 'Weather service unavailable';
      c.errorDetail = netErrorDetail(res);
      if (c.errorDetail) env.log('weather: fetch failed for ' + c.name + ': ' + c.errorDetail);
      return;
    }
    var d = res.json;
    c.current = {
      temp: Math.round(d.current.temperature_2m),
      humidity: Math.round(d.current.relative_humidity_2m),
      wind: Math.round(d.current.wind_speed_10m),
      feels: d.current.apparent_temperature != null ? Math.round(d.current.apparent_temperature) : null,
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
        precip: (d.daily.precipitation_probability_max && d.daily.precipitation_probability_max[i] != null)
          ? Math.round(d.daily.precipitation_probability_max[i]) : null,
        code: d.daily.weather_code[i]
      });
    }
    // The next HOURS hours starting from the current hour.
    c.hourly = [];
    if (d.hourly && d.hourly.time) {
      var curPrefix = d.current.time.substring(0, 13); // "2026-06-07T15"
      var startIdx = 0;
      for (var hi = 0; hi < d.hourly.time.length; hi++) {
        if (d.hourly.time[hi].substring(0, 13) >= curPrefix) { startIdx = hi; break; }
      }
      var pp = d.hourly.precipitation_probability;
      for (var k = startIdx; k < d.hourly.time.length && c.hourly.length < HOURS; k++) {
        c.hourly.push({
          h: parseInt(d.hourly.time[k].substring(11, 13), 10),
          temp: Math.round(d.hourly.temperature_2m[k]),
          code: d.hourly.weather_code[k],
          pp: (pp && pp[k] != null) ? Math.round(pp[k]) : null
        });
      }
    }
    // Today's sunrise / sunset (local), as fractional hours for graph placement.
    c.sun = null;
    if (d.daily && d.daily.sunrise && d.daily.sunset && d.daily.sunrise[0] && d.daily.sunset[0]) {
      var hourFrac = function(iso) {
        return parseInt(iso.substring(11, 13), 10) + parseInt(iso.substring(14, 16), 10) / 60;
      };
      c.sun = {
        riseH: hourFrac(d.daily.sunrise[0]),
        setH: hourFrac(d.daily.sunset[0]),
        riseLabel: fmtClock(d.daily.sunrise[0]),
        setLabel: fmtClock(d.daily.sunset[0])
      };
    }
    c.lastFetch = Date.now();
    c.unit = 'C';
    c.error = null;
    c.errorDetail = null;
  });
}

// st, not env.state: this lands from an async GPS/JNI callback, and env is one
// object whose .state is swapped per instance only while that instance runs,
// so env.state there is whichever widget rendered last (a modal_host copy of
// weather then never got its fix and sat on "Finding your location...").
function applyLocalFix(env, st, lat, lon, name) {
  var c = st.cities[0];
  if (!c || !c.isLocal) return;
  c.error = null;
  c.errorDetail = null;
  c.lat = lat;
  c.lon = lon;
  if (name) c.name = name;
  c.lastFetch = 0;
  c.current = null;
  c.daily = null;
  fetchForCity(env, 0, st);
}

// Prefer the device's real GPS fix (shared location provider — the same path the
// map app uses, backed by env.jni) and fall back to IP geolocation only when no
// fix is available. GPS coords are accurate; the city label is best-effort from
// ip-api (Open-Meteo geocoding has no reverse lookup).
function detectLocation(env) {
  var st = env.state;
  var c0 = st.cities[0];
  if (!c0 || !c0.isLocal) return;

  var ls = _locState.get(st);
  if (ls) {
    if (ls.gotFix || ls.fallbackStarted) return;
    // A saved location must not stop the wait for the grant dialog: the live
    // fix starts only once the permission is seen here.
    if (!(ls.permWaitUntil > 0) && (c0.lat != null || c0.error)) return;
    var now = Date.now();
    if (ls.permWaitUntil > 0) {
      if (now >= ls.permWaitUntil) {
        ls.permWaitUntil = 0;
        ls.ipFallback();
        return;
      }
      if (!ls.permChecking && now >= ls.permCheckAt) {
        ls.permChecking = true;
        ls.permCheckAt = now + 500;
        ls.prov.permission(env).then(function(ok) {
          ls.permChecking = false;
          if (ok) {
            ls.permWaitUntil = 0;
            ls.deadline = Date.now() + LOC_TIMEOUT_MS;
            ls.startProvider();
          }
        }, function() { ls.permChecking = false; });
      }
      env.timeout(500);
      return;
    }
    if (now >= ls.deadline) {
      ls.ipFallback();
      return;
    }
    env.timeout(Math.max(100, ls.deadline - now));
    return;
  }

  ls = {
    gotFix: false,
    fallbackStarted: false,
    deadline: Date.now() + LOC_TIMEOUT_MS,
    permWaitUntil: 0,
    permCheckAt: 0,
    permChecking: false,
    prov: null,
    ipFallback: null,
    startProvider: null
  };
  _locState.set(st, ls);

  // Nothing worked: say so on the My Location page (it offers Add city).
  function noFix(res) {
    var c = st.cities[0];
    if (!c || !c.isLocal || c.lat != null) return;
    c.error = res && isNetError(res) ? netErrorText(res, env) : 'Could not find your location';
    c.errorDetail = res ? netErrorDetail(res) : null;
  }

  function ipFallback() {
    if (ls.fallbackStarted || ls.gotFix) return;
    ls.fallbackStarted = true;
    if (netUnavailable(env)) { noFix(null); return; }
    env.http('http://ip-api.com/json/?fields=city,lat,lon', {}, function(res) {
      if (res.json && res.json.lat && res.json.lon) {
        applyLocalFix(env, st, res.json.lat, res.json.lon, res.json.city || 'My Location');
      } else {
        noFix(res);
      }
    });
  }
  ls.ipFallback = ipFallback;

  // Name the GPS fix by reverse-geocoding the actual coordinates. ip-api's city
  // reflects the ISP egress (e.g. "Chelsea" while you're in Cambridge), so use
  // the real lat/lon via Nominatim (OSM) instead.
  function labelFromCoords(lat, lon) {
    var url = 'https://nominatim.openstreetmap.org/reverse?lat=' + lat + '&lon=' + lon
      + '&format=json&zoom=12&addressdetails=1';
    env.http(url, { headers: { 'User-Agent': 'vibe-os-weather/1.0' } }, function(res) {
      var c = st.cities[0];
      if (!res.json || !c || !c.isLocal) return;
      var a = res.json.address || {};
      var name = a.city || a.town || a.village || a.municipality || a.suburb
        || a.county || res.json.name;
      if (name) c.name = name;
    });
  }

  var prov;
  try { prov = require('location'); } catch (e) { prov = null; }
  if (!prov || !prov.get || (prov.available && !prov.available(env))) { ipFallback(); return; }
  ls.prov = prov;

  function startProvider() {
    // Last-known first for an instant value, then actively request a live fix and
    // upgrade to it when it lands (getLastKnownLocation can be hours stale).
    var gotLastKnown = false;
    Promise.resolve(prov.get(env)).then(function(r) {
      if (r && typeof r.lat === 'number' && typeof r.lng === 'number') {
        gotLastKnown = true;
        ls.gotFix = true;
        applyLocalFix(env, st, r.lat, r.lng, null);
        labelFromCoords(r.lat, r.lng);
      }
    }, function() {});

    if (prov.getFresh) {
      Promise.resolve(prov.getFresh(env)).then(function(r) {
        if (r && typeof r.lat === 'number' && typeof r.lng === 'number') {
          ls.gotFix = true;
          applyLocalFix(env, st, r.lat, r.lng, null);
          labelFromCoords(r.lat, r.lng);
        } else if (!gotLastKnown && !ls.gotFix) {
          ipFallback();
        }
      }, function() { if (!gotLastKnown && !ls.gotFix) ipFallback(); });
    }
    env.timeout(LOC_TIMEOUT_MS);
  }
  ls.startProvider = startProvider;

  // Android runtime location permission: check before calling get/getFresh so
  // missing permission prompts once instead of hanging in requestLocationUpdates.
  if (prov.permission && !(env.location && env.location.get)) {
    prov.permission(env).then(function(ok) {
      if (ok) {
        startProvider();
      } else if (!st.locPermAsked && prov.askPermission) {
        st.locPermAsked = true;
        prov.askPermission(env);
        ls.permWaitUntil = Date.now() + PERM_WAIT_MS;
        ls.permCheckAt = Date.now() + 500;
        env.timeout(500);
      } else {
        ipFallback();
      }
    }, function() { ipFallback(); });
    env.timeout(500);
    return;
  }

  startProvider();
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
  ctx.setColor(THEME.ink);
  for (var i = 0; i < 8; i++) {
    var a = i * Math.PI / 4;
    ctx.drawLine(cx + Math.floor(Math.cos(a) * rayIn), cy + Math.floor(Math.sin(a) * rayIn),
      cx + Math.floor(Math.cos(a) * rayOut), cy + Math.floor(Math.sin(a) * rayOut));
    ctx.drawLine(cx + Math.floor(Math.cos(a) * rayIn) + 1, cy + Math.floor(Math.sin(a) * rayIn),
      cx + Math.floor(Math.cos(a) * rayOut) + 1, cy + Math.floor(Math.sin(a) * rayOut));
  }
  ctx.fillCircle(cx, cy, r);
  ctx.setColor(THEME.bg); ctx.fillCircle(cx, cy, r - 3); ctx.setColor(THEME.ink);
}
function drawCloud(ctx, cx, cy, s) {
  var bw = Math.floor(s * 0.5), bh = Math.floor(s * 0.18), baseY = cy + Math.floor(s * 0.06);
  ctx.setColor(THEME.ink);
  ctx.fillCircle(cx - Math.floor(bw * 0.28), baseY - Math.floor(bh * 0.7), Math.floor(s * 0.18));
  ctx.fillCircle(cx + Math.floor(bw * 0.1), baseY - Math.floor(bh * 1.3), Math.floor(s * 0.22));
  ctx.fillCircle(cx + Math.floor(bw * 0.32), baseY - Math.floor(bh * 0.5), Math.floor(s * 0.15));
  ctx.fillRect(cx - Math.floor(bw * 0.45), baseY - bh, Math.floor(bw * 0.9), bh * 2);
  ctx.setColor(THEME.bg);
  ctx.fillCircle(cx - Math.floor(bw * 0.28), baseY - Math.floor(bh * 0.7), Math.floor(s * 0.15));
  ctx.fillCircle(cx + Math.floor(bw * 0.1), baseY - Math.floor(bh * 1.3), Math.floor(s * 0.19));
  ctx.fillCircle(cx + Math.floor(bw * 0.32), baseY - Math.floor(bh * 0.5), Math.floor(s * 0.12));
  ctx.fillRect(cx - Math.floor(bw * 0.42), baseY - bh + 3, Math.floor(bw * 0.84), bh * 2 - 6);
  ctx.setColor(THEME.ink);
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
  ctx.setColor(THEME.ink);
  if (code <= 1) drawSun(ctx, cx, cy, s);
  else if (code === 2) drawPartlyCloudy(ctx, cx, cy, s);
  else if (code === 3) drawCloud(ctx, cx, cy, s);
  else if (code >= 45 && code <= 48) { drawCloud(ctx, cx, cy - Math.floor(s * 0.08), s); drawFog(ctx, cx, cy + Math.floor(s * 0.18), s); }
  else if (code >= 51 && code <= 57) { drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s); drawRainDrops(ctx, cx, cy + Math.floor(s * 0.1), s, 2); }
  else if (code >= 61 && code <= 67 || code >= 80 && code <= 82) { drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s); drawRainDrops(ctx, cx, cy + Math.floor(s * 0.1), s, 4); }
  else if (code >= 71 && code <= 77 || code >= 85 && code <= 86) { drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s); drawSnowflakes(ctx, cx, cy + Math.floor(s * 0.1), s, 3); }
  else if (code >= 95) { drawCloud(ctx, cx, cy - Math.floor(s * 0.1), s); drawLightning(ctx, cx, cy + Math.floor(s * 0.05), s); }
  else drawCloud(ctx, cx, cy, s);
  ctx.setColor(THEME.ink);
}

function drawSmallIcon(ctx, x, y, sz, code) {
  var cx = x + Math.floor(sz / 2), cy = y + Math.floor(sz / 2);
  ctx.setColor(THEME.ink);
  if (code <= 1) {
    var r = Math.floor(sz * 0.2);
    ctx.fillCircle(cx, cy, r);
    ctx.setLineWidth(2);
    for (var i = 0; i < 8; i++) { var a = i * Math.PI / 4;
      ctx.drawLine(cx + Math.floor(Math.cos(a) * (r + 2)), cy + Math.floor(Math.sin(a) * (r + 2)),
        cx + Math.floor(Math.cos(a) * (r + 5)), cy + Math.floor(Math.sin(a) * (r + 5))); }
    ctx.setLineWidth(1);
  } else if (code <= 3) {
    var cr = Math.floor(sz * 0.18);
    ctx.fillCircle(cx - 2, cy - 1, cr); ctx.fillCircle(cx + 3, cy - 3, cr + 1); ctx.fillRect(cx - 4, cy, 13, cr);
    ctx.setColor(THEME.bg); ctx.fillCircle(cx - 2, cy - 1, cr - 2); ctx.fillCircle(cx + 3, cy - 3, cr - 1); ctx.fillRect(cx - 2, cy, 10, cr - 2); ctx.setColor(THEME.ink);
  } else if (code >= 45 && code <= 48) {
    for (var i = 0; i < 3; i++) ctx.fillRect(cx - 6, cy - 3 + i * 4, 12 - (i % 2) * 3, 2);
  } else if (code >= 51 && code <= 67 || code >= 80 && code <= 82) {
    var cr = Math.floor(sz * 0.14);
    ctx.fillCircle(cx - 1, cy - 3, cr); ctx.fillCircle(cx + 3, cy - 5, cr + 1); ctx.fillRect(cx - 3, cy - 3, 10, cr);
    ctx.setColor(THEME.bg); ctx.fillRect(cx - 2, cy - 3, 8, cr - 1); ctx.setColor(THEME.ink);
    ctx.drawLine(cx - 2, cy + 2, cx - 3, cy + 5); ctx.drawLine(cx + 3, cy + 2, cx + 2, cy + 5);
  } else if (code >= 71 && code <= 77 || code >= 85 && code <= 86) {
    var cr = Math.floor(sz * 0.14);
    ctx.fillCircle(cx - 1, cy - 3, cr); ctx.fillCircle(cx + 3, cy - 5, cr + 1); ctx.fillRect(cx - 3, cy - 3, 10, cr);
    ctx.setColor(THEME.bg); ctx.fillRect(cx - 2, cy - 3, 8, cr - 1); ctx.setColor(THEME.ink);
    ctx.fillCircle(cx - 2, cy + 4, 1); ctx.fillCircle(cx + 3, cy + 3, 1);
  } else if (code >= 95) {
    var cr = Math.floor(sz * 0.14);
    ctx.fillCircle(cx - 1, cy - 3, cr); ctx.fillCircle(cx + 3, cy - 5, cr + 1); ctx.fillRect(cx - 3, cy - 3, 10, cr);
    ctx.setColor(THEME.bg); ctx.fillRect(cx - 2, cy - 3, 8, cr - 1); ctx.setColor(THEME.ink);
    ctx.drawLine(cx + 1, cy + 1, cx - 1, cy + 4); ctx.drawLine(cx - 1, cy + 4, cx + 2, cy + 4); ctx.drawLine(cx + 2, cy + 4, cx, cy + 7);
  } else {
    var cr = Math.floor(sz * 0.18);
    ctx.fillCircle(cx - 2, cy - 1, cr); ctx.fillCircle(cx + 3, cy - 3, cr + 1); ctx.fillRect(cx - 4, cy, 12, cr);
  }
  ctx.setColor(THEME.ink);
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

// Compact hour/sun labels; Settings' 24h clock format gives "15" / "18:42".
function fmtHour(env, h) {
  if (clockUses24h(env)) return pad2(h);
  var ap = h < 12 ? 'a' : 'p';
  var hr = h % 12; if (hr === 0) hr = 12;
  return hr + ap;
}

function fmtSunH(env, frac) {
  var h = Math.floor(frac), m = Math.round((frac - h) * 60);
  if (m === 60) { h++; m = 0; }
  if (clockUses24h(env)) return pad2(h % 24) + ':' + pad2(m);
  var ap = h < 12 ? 'a' : 'p', hr = h % 12; if (hr === 0) hr = 12;
  return hr + ':' + pad2(m) + ap;
}

function fmtClock(iso) {
  var h = parseInt(iso.substring(11, 13), 10), m = iso.substring(14, 16);
  var ap = h < 12 ? 'a' : 'p', hr = h % 12; if (hr === 0) hr = 12;
  return hr + ':' + m + ap;
}


// --- Hourly strip ---------------------------------------------------------
// The next HOURS hours as one wide strip, HOUR_VIEW hours to a screen width.
// It pages HOUR_VIEW hours at a time: on e-ink a swipe (or a slow drag, or
// the chevrons) turns it in one refresh. With a layer engine the strip is one
// column card per hour (a keyed ui.canvas whose deps are the hours it shows),
// all parented to one invisible group node: a drag only translates the group
// under the finger (env.layers.to, duration 0: no JS render) and the release
// settles it onto a page; a refresh that changes one hour repaints that
// hour's column and the two whose curve segments reach it. With no env.layers
// (or embedded) it is drawn straight into the frame at the page's offset.
var HOURS = 48, HOUR_VIEW = 12;
var _hrCmd = null;             // the group origin last commanded with to()
var _hrGest = null;            // {gid, off0, dx} while a finger drags the strip

// Geometry of the strip for n hours at this width. Every x is a whole pixel
// so the texture slid to a page lands exactly on the direct drawing.
function hourGeom(ctx, env, hrs) {
  var W = env.w, n = hrs.length;
  var gx = PAD + 6, gw = W - PAD * 2 - 12;
  var colW = gw / (HOUR_VIEW - 1);
  var xs = [];
  for (var i = 0; i < n; i++) xs.push(gx + Math.round(i * colW));
  var pages = n <= HOUR_VIEW ? 1 : 1 + Math.ceil((n - HOUR_VIEW) / HOUR_VIEW);
  var offs = [];
  for (var p = 0; p < pages; p++) {
    var first = Math.min(p * HOUR_VIEW, Math.max(0, n - HOUR_VIEW));
    offs.push(xs[first] - xs[0]);
  }
  var maxPP = 0;
  for (var k = 0; k < n; k++) if (hrs[k].pp != null && hrs[k].pp > maxPP) maxPP = hrs[k].pp;
  ctx.setFont(FONT.small);
  var smallH = ctx.measureText('N').height;
  // Room above the plot for the sunrise/sunset and temperature labels.
  var plotTop = smallH + 4, plotH = uiSize(50, env, { min: 50, max: 100 }), baseY = plotTop + plotH;
  var afterTicks = baseY + 5 + smallH;
  // Precip: a label row (the peak's %) above 14px bars.
  var h = maxPP > 0 ? afterTicks + smallH + 2 + 14 + GAP : afterTicks + GAP;
  h += h & 1;   // even: the card's center sits on a whole pixel
  var stripW = (n ? xs[n - 1] : 0) + gx;
  stripW += stripW & 1;
  return { n: n, xs: xs, colW: colW, pages: pages, offs: offs, maxPP: maxPP,
           plotTop: plotTop, plotH: plotH, baseY: baseY, afterTicks: afterTicks, smallH: smallH,
           h: h, w: Math.max(W, stripW) };
}

// Which hours carry a temperature label (first / last / min / max of every
// screenful) and which carry the precip peak label. Pure data: the strip's
// drawing and the column cards' deps both read it.
function hourMarks(g, hrs) {
  var n = g.n, mn = 999, mx = -999;
  for (var a = 0; a < n; a++) {
    if (hrs[a].temp < mn) mn = hrs[a].temp;
    if (hrs[a].temp > mx) mx = hrs[a].temp;
  }
  // peaks is a list, one per screenful: the last screenful overlaps the one
  // before it when n is not a multiple of HOUR_VIEW, and the label is drawn
  // once per screenful (as it always was).
  var lbls = {}, peaks = [], peak = {};
  for (var p = 0; p < g.pages; p++) {
    var f0 = Math.round(g.offs[p] / g.colW), f1 = Math.min(n - 1, f0 + HOUR_VIEW - 1);
    var lo = f0, hi = f0, pk = -1;
    for (var q = f0; q <= f1; q++) {
      if (hrs[q].temp < hrs[lo].temp) lo = q;
      if (hrs[q].temp > hrs[hi].temp) hi = q;
      if (hrs[q].pp == null || hrs[q].pp <= 0) continue;
      if (pk < 0 || hrs[q].pp > hrs[pk].pp) pk = q;
    }
    lbls[f0] = 1; lbls[f1] = 1;
    if (lo > f0 + 1 && lo < f1 - 1) lbls[lo] = 1;
    if (hi > f0 + 1 && hi < f1 - 1) lbls[hi] = 1;
    if (pk >= 0) { peaks.push(pk); peak[pk] = 1; }
  }
  return { mn: mn, mx: mx, lbls: lbls, peaks: peaks, peak: peak };
}

// Draw the strip with its left edge at x = ox (strip x 0) and top at y = oy.
// win {x0, x1} (strip x) limits the work to what can reach that span -- a
// column card draws only its own neighbourhood; every lattice (night dots,
// stippled baseline) keeps its phase, so the pixels are the full drawing's.
// Without win the whole strip is drawn; points off the surface fall outside.
function drawHourStrip(ctx, env, c, hrs, g, ox, oy, win) {
  var n = g.n, plotTop = oy + g.plotTop, baseY = oy + g.baseY, plotH = g.plotH;
  var mk = hourMarks(g, hrs), mn = mk.mn, mx = mk.mx;
  var rng = (mx - mn) || 1, ws = hrs[0].h;
  // Strip-x reach of the window; text is never wider than two columns.
  var reach = Math.ceil(g.colW * 2) + 8;
  var wx0 = win ? win.x0 : -1e9, wx1 = win ? win.x1 : 1e9;
  var near = function(sx) { return sx >= wx0 - reach && sx < wx1 + reach; };
  var pts = [];
  for (var i = 0; i < n; i++) {
    pts.push({ x: ox + g.xs[i], y: baseY - Math.floor((hrs[i].temp - mn) / rng * plotH),
               t: hrs[i].temp, h: hrs[i].h, pp: hrs[i].pp });
  }
  var x0 = pts[0].x, x1 = pts[n - 1].x;
  var hourAt = function(x) { return ws + (x - x0) / g.colW; };
  // First lattice point at or after screen x lo, stepping `step` from x0.
  var from = function(step) {
    if (!win) return x0;
    var lo = ox + wx0 - 2;
    return lo <= x0 ? x0 : x0 + Math.ceil((lo - x0) / step) * step;
  };
  var until = win ? ox + wx1 + 2 : 1e9;
  ctx.setColor(THEME.ink);

  // Day/night: dotted texture over night columns (under the curve).
  if (c.sun) {
    for (var nx = from(6); nx <= x1 && nx < until; nx += 6) {
      var hod = hourAt(nx) % 24;
      if (hod < c.sun.riseH || hod >= c.sun.setH)
        for (var ny = plotTop + 4; ny < baseY; ny += 8) ctx.fillRect(nx, ny, 1, 1);
    }
  }
  // Stippled baseline, curve, dots.
  for (var bx = from(4); bx < x1 && bx < until; bx += 4) ctx.fillRect(bx, baseY, 2, 2);
  ctx.setLineWidth(2);
  for (var li = 0; li < n - 1; li++) {
    if (win && (g.xs[li + 1] < wx0 - 4 || g.xs[li] >= wx1 + 4)) continue;
    ctx.drawLine(pts[li].x, pts[li].y, pts[li + 1].x, pts[li + 1].y);
  }
  ctx.setLineWidth(1);
  for (var di = 0; di < n; di++) {
    if (win && (g.xs[di] < wx0 - 6 || g.xs[di] >= wx1 + 6)) continue;
    ctx.fillCircle(pts[di].x, pts[di].y, 3);
  }

  // Sunrise / sunset markers, every day the strip covers.
  ctx.setFont(FONT.small);
  if (c.sun) {
    var span = n - 1;
    var marks = [[c.sun.setH, fmtSunH(env, c.sun.setH)], [c.sun.riseH, fmtSunH(env, c.sun.riseH)]];
    for (var m = 0; m < marks.length; m++) {
      for (var v = marks[m][0]; v <= ws + span; v += 24) {
        if (v < ws) continue;
        var emx = x0 + Math.round((v - ws) * g.colW);
        if (!near(emx - ox)) continue;
        for (var my = plotTop; my < baseY; my += 6) ctx.fillRect(emx, my, 1, 3);
        var elm = ctx.measureText(marks[m][1]);
        ctx.fillText(marks[m][1], emx - Math.floor(elm.width / 2), plotTop - elm.height - 1);
      }
    }
  }

  // Temps: first / last / min / max of every screenful.
  for (var key in mk.lbls) {
    var pt = pts[+key];
    if (!near(g.xs[+key])) continue;
    var ts = pt.t + '\xB0', tm = ctx.measureText(ts);
    var ly = pt.y - tm.height - 3;
    if (ly < plotTop - tm.height - 2) ly = pt.y + 5;
    ctx.fillText(ts, pt.x - Math.floor(tm.width / 2), ly);
  }
  // Hour ticks every 3h.
  for (var ti = 0; ti < n; ti += 3) {
    if (!near(g.xs[ti])) continue;
    var lbl = ti === 0 ? 'Now' : fmtHour(env, pts[ti].h);
    var lm = ctx.measureText(lbl);
    var tx = pts[ti].x - Math.floor(lm.width / 2);
    if (ti === 0 && tx < x0 - 6) tx = x0 - 6;
    ctx.fillText(lbl, tx, baseY + 5);
  }
  // Precip bars under the ticks; the peak of each screenful is labelled.
  if (g.maxPP > 0) {
    var ppH = 14, ppBaseY = oy + g.afterTicks + g.smallH + 2 + ppH;
    for (var b = 0; b < n; b++) {
      if (pts[b].pp == null || pts[b].pp <= 0) continue;
      if (win && (g.xs[b] < wx0 - 4 || g.xs[b] >= wx1 + 4)) continue;
      var bh = Math.max(3, Math.round(pts[b].pp / 100 * ppH));
      ctx.fillRect(pts[b].x - 3, ppBaseY - bh, 6, bh);
    }
    for (var pq = 0; pq < mk.peaks.length; pq++) {
      var pk = mk.peaks[pq], pkp = pts[pk];
      if (!near(g.xs[pk])) continue;
      var pl = pkp.pp + '%', plm = ctx.measureText(pl);
      ctx.fillText(pl, pkp.x - Math.floor(plm.width / 2), ppBaseY - ppH - plm.height);
    }
  }
}

// Move the strip's group node: its origin is strip x 0, at x = -off. A live
// drag position (live) is never "settled", so the next render puts the strip
// back on its page if the finger went away.
function hourMove(env, g, top, off, duration, live) {
  if (!g.gkey) return;
  // The group is 2x2 and its origin is its top-left corner: center = origin + 1.
  env.layers.to(g.gkey, { cx: 1 - off, cy: top + 1, duration: duration || 0, ease: 'ease' });
  _hrCmd = live ? null : g.gkey + ':' + (-off) + ':' + top;
}

// Rubber band past either end of the strip.
function hourRubber(g, off) {
  var max = g.offs[g.pages - 1];
  if (off < 0) return Math.round(off / 3);
  if (off > max) return Math.round(max + (off - max) / 3);
  return Math.round(off);
}

// The pre-release seed list. A list still exactly equal to it was never
// curated, so it is trimmed to My Location on load.
var OLD_SEED = ['San Francisco, California, United States', 'Oakland, California, United States', 'New York', 'London'];

// My Location needs a location backend (GPS/network) or, failing that, the
// network for the IP-geolocation fallback.
function canLocate(env) {
  var prov;
  try { prov = require('location'); } catch (e) { prov = null; }
  if (prov && prov.available && prov.available(env)) return true;
  return !netUnavailable(env);
}

function ensureDefaults(env) {
  var s = env.state;
  if (!s.cities) {
    s.cities = canLocate(env)
      ? [{ name: 'My Location', lat: null, lon: null, isLocal: true, current: null, daily: null, lastFetch: 0, error: null }]
      : [];
  } else if (s.cities.length === OLD_SEED.length + 1 && s.cities[0] && s.cities[0].isLocal &&
             OLD_SEED.every(function(n, i) { return s.cities[i + 1] && s.cities[i + 1].name === n; })) {
    s.cities = [s.cities[0]];
  }
  initState(env, { page: 0, view: 'weather', searchBuf: '' });
  if (s.page >= s.cities.length) s.page = Math.max(0, s.cities.length - 1);
}

// --- City list view ---
function renderList(ctx, env) {
  var W = env.w, H = env.h, s = env.state;

  // Prefetch all cities
  for (var j = 0; j < s.cities.length; j++) fetchForCity(env, j);

  ctx.clear(THEME.bg); ctx.setColor(THEME.ink);
  var y = drawHeader(ctx, env, 'Cities');

  var rowH = uiTouchSize(env, 70, { min: 68, max: 120 });
  var addH = uiTouchSize(env, 48, { min: 48, max: 84 });
  var listH = H - y - addH - GAP * 3 - uiPagerHeight(env);
  pageList(ctx, env, {
    items: s.cities.length, y: y, h: listH, rowH: rowH, stateKey: 'listScroll', managed: true,
    renderItem: function(i, ix, iy, iw) {
      var c = s.cities[i];
      var rowId = 'city_' + i, delId = 'del_' + i;
      var pressed = env.input.pressed === rowId;
      if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor(THEME.bg); }

      var delRes = c.isLocal ? 0 : 40;

      // Temp on the right first, so we know how much room the name has.
      var tempX = ix + iw - GAP - delRes;
      if (c.current) {
        ctx.setFont(FONT.heading);
        var temp = c.current.temp + '\xB0';
        var tm = ctx.measureText(temp);
        tempX = ix + iw - GAP - tm.width - delRes;
        ctx.fillText(temp, tempX, iy + Math.floor((rowH - tm.height) / 2));
      }

      // Name, truncated so it never collides with the temp/delete column.
      ctx.setFont(FONT.title);
      var nameMaxW = tempX - GAP - (ix + GAP);
      var nm = truncateText(ctx, c.name, nameMaxW);
      var lm = ctx.measureText(nm);
      ctx.fillText(nm, ix + GAP, iy + Math.floor((rowH - lm.height) / 2));

      if (pressed) ctx.setColor(THEME.ink);
      env.hitZone(ix, iy, iw - delRes, rowH, rowId);

      if (!c.isLocal) {
        var xbx = ix + iw - GAP - 20;
        drawIcon(ctx, 'close', xbx, iy + Math.floor((rowH - 20) / 2), 20, 20);
        env.hitZone(xbx - 12, iy, 44, rowH, delId);
      }

      ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
    }
  });

  // Add City button at bottom
  ctx.setFont(FONT.body);
  var addW = Math.max(uiTouchSize(env, 180, { min: 180, max: 300 }), buttonWidth(ctx, '+ Add City'));
  drawButton(ctx, env, '+ Add City', Math.floor((W - addW) / 2), H - addH - GAP, addW, addH, 'add_btn');
}

// --- Search view ---
function renderSearch(ctx, env) {
  var W = env.w, H = env.h, s = env.state;

  ctx.clear(THEME.bg); ctx.setColor(THEME.ink);
  var y = drawHeader(ctx, env, 'Add City');
  y += GAP;

  var fieldH = uiTouchSize(env, 48, { min: 48, max: 82 });
  inputField(ctx, env, s, 'searchBuf', {
    id: 'search_field',
    managed: true,
    x: PAD,
    y: y,
    w: W - PAD * 2,
    h: fieldH,
    focused: true,
    placeholder: 'Type city name, press Enter'
  });
  y += fieldH + GAP * 2;

  if (s.searching) { ctx.setFont(FONT.body); centerText(ctx, 'Searching...', y, W); return; }

  if (s.searchResults && s.searchResults.length > 0) {
    var rowH = uiTouchSize(env, 44, { min: 44, max: 78 });
    pageList(ctx, env, {
      items: s.searchResults.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'resultScroll', managed: true,
      renderItem: function(i, ix, iy, iw) {
        var r = s.searchResults[i];
        var rid = 'result_' + i;
        var pressed = env.input.pressed === rid;
        if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor(THEME.bg); }
        ctx.setFont(FONT.body);
        var nm = ctx.measureText(r.name);
        ctx.fillText(r.name, ix + GAP, iy + Math.floor((rowH - nm.height) / 2));
        if (pressed) ctx.setColor(THEME.ink);
        env.hitZone(ix, iy, iw, rowH, rid);
        ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
      }
    });
  } else if (s.searchResults && s.searchResults.length === 0) {
    ctx.setFont(FONT.body); centerText(ctx, 'No results found', y + 20, W);
  }
}

// --- Retained tree --------------------------------------------------------
// The weather screen is a few static cards: the header, the hero (current
// conditions), the hourly caption, one column per hour, the 7-day caption and
// one row per day. layout() declares each as a keyed ui.canvas whose deps are
// exactly the data it shows, so a refresh repaints only the cards whose data
// changed. render() keeps what is not a card: the white base, hit zones, the
// pager (drawPageIndicator), the transient states (no cities, no fix,
// loading/offline, all with their own buttons), and the Cities / Add City
// views (pageList + inputField, immediate mode).

// Cards cut, as the screen always did: no enter fade, no FLIP, gone at once.
var WX_CUT = { duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };
var WX_REST = { opacity: 1, scale: 1 };
var _wxFrame = null;   // {owner, m}: layout()'s model, reused by the render right after it

function wxOwner(env) { return String(env.spec || '') + '#' + String(env.instanceId || ''); }

// Cards need the layer engine, env.ui, and a ctx to measure with before
// render runs. Embedded (modal_host) draws the same pieces by hand.
function wxTree(env) {
  var L = env.layers;
  return !!(L && env.ui && env._ctx && typeof L.card === 'function' &&
            typeof L.paint === 'function' && typeof L.useTexture === 'function' &&
            typeof L.to === 'function' && !isEmbedded(env));
}

// Stable short id per city for card keys (keys are capped at 64 bytes with
// the tree path): coming back to a city binds its textures, no repaint.
function wxCityId(c) {
  if (c.isLocal) return 'loc';
  var str = c.name + '|' + c.lat + '|' + c.lon, h = 0x811c9dc5;
  for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

// The side effects the screen has always had on every frame.
function wxPrepare(env) {
  var s = env.state;
  ensureDefaults(env);
  if (s.cities[0] && s.cities[0].isLocal) detectLocation(env);
  if (s.view === 'weather' && s.cities[s.page]) fetchForCity(env, s.page);
}

// drawHeader's Back zone and Cities action, without drawing: the tree's
// header card paints drawHeader into its texture, render registers these.
function wxHeaderModel(ctx, env, title, action) {
  var W = env.w, rowY = uiHeaderTopInset(env) + PAD - 4, rowH = FONT.back + 14;
  _updateBackZone(env);
  var bz = { x: _backZone.x, y: _backZone.y, w: _backZone.w, h: _backZone.h };
  var hd = { title: title, action: action, bz: bz, backDown: pressing(env, bz.x, bz.y, bz.w, bz.h),
             act: null, actDown: false, h: uiHeaderHeight(env) };
  if (action) {
    ctx.setFont(FONT.back);
    var aw = Math.ceil(ctx.measureText(action.label).width) + 24;
    hd.act = { x: W - PAD - aw, y: rowY, w: aw, h: rowH, id: action.id };
    hd.actDown = pressing(env, hd.act.x, hd.act.y, aw, rowH);
  }
  return hd;
}

function wxDrawHeader(ctx, env, hd) {
  return drawHeader(ctx, env, hd.title, hd.action ? { action: hd.action } : null);
}

// --- Data cards (draw at dy: the card's top in the target) ---
function drawHero(ctx, env, c, y, heroH, iconSize) {
  var W = env.w;
  var today = c.daily[0] || { hi: c.current.temp, lo: c.current.temp };
  drawWeatherIcon(ctx, PAD + Math.floor(iconSize / 2), y + Math.floor(heroH / 2), iconSize, c.current.code);

  // Right column: a few key stats only (precip lives on the graph + 7-day below)
  var slines = ['H ' + today.hi + '\xB0  L ' + today.lo + '\xB0'];
  if (c.current.feels != null) slines.push('Feels ' + c.current.feels + '\xB0');
  slines.push('Hum ' + c.current.humidity + '%');
  slines.push('Wind ' + c.current.wind + 'km/h');
  ctx.setFont(FONT.small);
  var colW = 0;
  for (var di = 0; di < slines.length; di++) { var dw = ctx.measureText(slines[di]).width; if (dw > colW) colW = dw; }
  var colX = W - PAD - colW, lineH = uiSize(22, env, { min: 22, max: 40 });
  var cyS = y + Math.floor((heroH - slines.length * lineH) / 2);
  for (var di2 = 0; di2 < slines.length; di2++) ctx.fillText(slines[di2], colX, cyS + di2 * lineH);

  // Center: big temp with condition beneath it
  var tempCx = Math.floor((PAD + iconSize + GAP + colX - GAP) / 2);
  ctx.setFont(FONT.jumbo, 'bold');
  var tempStr = c.current.temp + '\xB0', tmm = ctx.measureText(tempStr);
  ctx.setFont(FONT.body);
  var cond = weatherDesc(c.current.code), cmh = ctx.measureText(cond).height, cmw = ctx.measureText(cond).width;
  var stackTop = y + Math.floor((heroH - (tmm.height + 2 + cmh)) / 2);
  ctx.setFont(FONT.jumbo, 'bold');
  ctx.fillText(tempStr, tempCx - Math.floor(tmm.width / 2), stackTop);
  ctx.setFont(FONT.body);
  ctx.fillText(cond, tempCx - Math.floor(cmw / 2), stackTop + tmm.height + 2);
}

// Rule + "NEXT 12 HOURS" + the strip's pager. cap.* are absolute; dy shifts.
function drawHourCaption(ctx, env, cap, dy) {
  ctx.setColor(THEME.ink);
  ctx.fillRect(PAD, cap.ruleY + dy, env.w - PAD * 2, RULE);
  ctx.setColor(THEME.ink);
  drawCaps(ctx, env, cap.label, PAD, cap.y + dy);
  if (cap.pages > 1) {
    ctx.setFont(FONT.small);
    ctx.fillText(cap.pg, cap.txtX, cap.txtY + dy);
    if (cap.page > 0) drawIcon(ctx, 'chevron_left', cap.prevX, cap.iy + dy, cap.ic, cap.ic);
    if (cap.page < cap.pages - 1) drawIcon(ctx, 'chevron_right', cap.nextX, cap.iy + dy, cap.ic, cap.ic);
  }
}

function drawForecastHead(ctx, env, ruleY, capY) {
  ctx.setColor(THEME.ink);
  ctx.fillRect(PAD, ruleY, env.w - PAD * 2, RULE);
  drawCaps(ctx, env, '7-day forecast', PAD, capY);   // round-4 section label
}

function drawDayRow(ctx, env, f, ry, d) {
  var W = env.w, rowH = d.rowH;
  ctx.setFont(FONT.body); ctx.setColor(THEME.ink);
  var dm = ctx.measureText(f.day);
  ctx.fillText(f.day, d.cD, ry + Math.floor((rowH - dm.height) / 2));
  drawSmallIcon(ctx, d.cI, ry + 3, d.siSz, f.code);
  // Stippled track (range of temps)
  var trackY = ry + Math.floor(rowH / 2);
  for (var sx = d.bX; sx < d.bX + d.bW; sx += 4) ctx.fillRect(sx, trackY, 2, 2);
  var lF = (f.lo - d.gLo) / d.tRange, hF = (f.hi - d.gLo) / d.tRange;
  var lX = d.bX + Math.floor(d.bW * lF), hX = d.bX + Math.floor(d.bW * hF);
  ctx.fillRect(lX, trackY - 3, Math.max(hX - lX, 6), 6);
  ctx.setFont(FONT.body, 'bold');
  var tl = f.lo + ' / ' + f.hi, tlm = ctx.measureText(tl);
  ctx.fillText(tl, W - PAD - tlm.width, ry + Math.floor((rowH - tlm.height) / 2));
}

// The weather view as data: { view, header, body, nodes, zones, strip }.
// nodes: {key, x, y, w, h, deps, draw(ctx, dx, dy)} drawing their absolute
// content shifted by (dx, dy). Strip columns are in the strip group's space.
function wxModel(ctx, env, tree) {
  var W = env.w, H = env.h, s = env.state;
  var m = { view: s.view, nodes: [], cols: [], zones: [], body: null, header: null, strip: null, pager: false };
  if (s.view !== 'weather') return m;
  var c = s.cities[s.page];
  if (!c) {
    m.header = wxHeaderModel(ctx, env, 'Weather', null);
    m.body = 'empty';
    return m;
  }
  m.city = c;
  m.cid = wxCityId(c);
  m.header = wxHeaderModel(ctx, env, c.name.split(',')[0].trim(), { label: 'Cities', id: 'list_btn' });
  m.pager = true;
  var y = m.header.h;
  m.y = y;
  if (c.isLocal && c.lat == null && c.error) { m.body = 'nofix'; return m; }
  if (!c.current || !c.daily) { m.body = 'loading'; return m; }
  var cid = m.cid;

  // Hero: icon | temp + condition | compact stat column
  var today = c.daily[0] || { hi: c.current.temp, lo: c.current.temp };
  var heroH = uiSize(118, env, { min: 118, max: 210 });
  var iconSize = uiIconSize(env, 86, { min: 86, max: 150 });
  var cur = c.current, heroY = y;
  m.nodes.push({ key: 'hero:' + cid, x: 0, y: heroY, w: W, h: heroH,
    deps: [W, heroH, iconSize, cur.code, cur.temp, cur.feels, cur.humidity, cur.wind, today.hi, today.lo],
    draw: function(cx, dx, dy) { drawHero(cx, env, c, heroY + dy, heroH, iconSize); } });
  y += heroH + GAP;

  // Hourly strip: caption card + one column card per hour.
  var hrs = c.hourly || [];
  if (hrs.length < 2) env.cache('_hrGeom', null);
  else {
    var ruleY = y;
    y += RULE + GAP + 4;
    var g = hourGeom(ctx, env, hrs);
    var page = Math.max(0, Math.min(g.pages - 1, s.hourPage || 0));
    s.hourPage = page;
    var first = Math.round(g.offs[page] / g.colW);
    var cap = { ruleY: ruleY, y: y, page: page, pages: g.pages,
                label: first === 0 ? 'Next ' + Math.min(HOUR_VIEW, g.n) + ' hours'
                                   : 'Hours +' + first + ' to +' + Math.min(g.n, first + HOUR_VIEW) };
    ctx.setFont(FONT.label, 'bold');   // drawCaps' font
    var capH = ctx.measureText('N').height;
    if (g.pages > 1) {
      ctx.setFont(FONT.small);
      cap.pg = (page + 1) + '/' + g.pages;
      var pgm = ctx.measureText(cap.pg);
      cap.ic = capH + 4;
      var zone = uiTouchSize(env, 44, { min: 44, max: 72 });
      cap.nextX = W - PAD - cap.ic; cap.txtX = cap.nextX - GAP - pgm.width; cap.prevX = cap.txtX - GAP - cap.ic;
      cap.iy = y + Math.floor((capH - cap.ic) / 2);
      cap.txtY = y + Math.floor((capH - pgm.height) / 2);
      var zy = y + Math.floor((capH - zone) / 2);
      m.zones.push([cap.prevX - Math.floor((zone - cap.ic) / 2), zy, zone, zone, 'hr_prev']);
      m.zones.push([cap.nextX - Math.floor((zone - cap.ic) / 2), zy, zone, zone, 'hr_next']);
    }
    y += capH + GAP;
    var top = y;
    m.nodes.push({ key: 'hcap:' + cid, x: 0, y: ruleY, w: W, h: top - ruleY,
      deps: [W, cap.label, cap.pages, cap.page, cap.pg || ''],
      draw: function(cx, dx, dy) { drawHourCaption(cx, env, cap, dy); } });

    var gkey = tree ? 'root/wx/hg:' + cid : null;
    var layered = tree && layersAnimate(env);
    g.gkey = gkey;
    env.cache('_hrGeom', { top: top, h: g.h, w: g.w, pages: g.pages, offs: g.offs, layered: layered, gkey: gkey });
    m.strip = { g: g, top: top, page: page, hrs: hrs, gkey: gkey };
    if (tree) m.cols = hourColumns(ctx, env, c, hrs, g, cid);
    y = top + g.h;
  }

  // Forecast header
  var fRule = y;
  y += RULE + GAP + 4;
  var fCap = y;
  ctx.setFont(FONT.label, 'bold');   // drawCaps' font
  y += ctx.measureText('7').height + GAP;
  m.nodes.push({ key: 'fcap', x: 0, y: fRule, w: W, h: y - fRule, deps: [W],
    draw: function(cx, dx, dy) { drawForecastHead(cx, env, fRule + dy, fCap + dy); } });

  // Temp range
  var gLo = 999, gHi = -999;
  for (var i = 0; i < c.daily.length; i++) {
    if (c.daily[i].lo < gLo) gLo = c.daily[i].lo;
    if (c.daily[i].hi > gHi) gHi = c.daily[i].hi;
  }
  // Dynamically size rows to fill remaining space (reserve bottom row for the page indicator only; Cities lives in the top bar)
  var btmRes = 48 + GAP * 2;
  var availH = H - btmRes - y;
  var numDays = Math.min(c.daily.length, 7);
  var rowH = Math.floor(availH / numDays);
  var rowMin = uiTouchSize(env, 28, { min: 28, max: 52 });
  var rowMax = uiTouchSize(env, 48, { min: 48, max: 92 });
  if (rowH < rowMin) rowH = rowMin;
  if (rowH > rowMax) rowH = rowMax;
  var siSz = rowH - 6;
  ctx.setFont(FONT.body);
  var maxDW = 0;
  for (var j = 0; j < c.daily.length; j++) { var dw2 = ctx.measureText(c.daily[j].day).width; if (dw2 > maxDW) maxDW = dw2; }
  ctx.setFont(FONT.body, 'bold');
  var tcW = ctx.measureText('00 / 00').width + GAP;
  var cD = PAD, cI = cD + maxDW + GAP, bX = cI + siSz + GAP, bE = W - PAD - tcW - GAP;
  var d = { rowH: rowH, siSz: siSz, cD: cD, cI: cI, bX: bX, bW: bE - bX, gLo: gLo, tRange: gHi - gLo || 1 };
  var dGeo = [W, rowH, siSz, cI, bX, d.bW, gLo, gHi];
  for (var k = 0; k < numDays; k++) {
    var ry = y + k * rowH;
    if (ry + rowH > H - btmRes) break;
    (function(f, ry, k) {
      m.nodes.push({ key: 'day:' + cid + ':' + k, x: 0, y: ry, w: W, h: rowH,
        deps: [dGeo, f.day, f.code, f.lo, f.hi],
        draw: function(cx, dx, dy) { drawDayRow(cx, env, f, ry + dy, d); } });
    })(c.daily[k], ry, k);
  }
  return m;
}

// One card per hour, in the strip group's space (x = strip x, y = 0). Column
// edges are even, halfway between two hours, so every texture lands on whole
// pixels. A column repaints when an hour whose drawing reaches it changes:
// its own and its neighbours' (the curve segments), within `reach` hours.
function hourColumns(ctx, env, c, hrs, g, cid) {
  var n = g.n, mk = hourMarks(g, hrs), cols = [];
  // Widest label vs. half a column: a wider label reaches two columns over.
  ctx.setFont(FONT.small);
  var lw = 0, probe = ['Now', '100%', '-88\xB0', fmtHour(env, 12), fmtHour(env, 23)];
  for (var p = 0; p < probe.length; p++) lw = Math.max(lw, ctx.measureText(probe[p]).width);
  var reach = lw / 2 + 4 > g.colW / 2 ? 2 : 1;
  var sun = c.sun ? [c.sun.riseH, c.sun.setH] : null;
  var geo = [env.w, g.w, g.h, n, g.colW, g.plotTop, g.plotH, g.smallH, g.maxPP > 0, g.pages,
             typeof clockUses24h === 'function' ? clockUses24h(env) : '', mk.mn, mk.mx, hrs[0].h, sun];
  var edge = [0];
  for (var i = 1; i < n; i++) edge.push(2 * Math.round((g.xs[i - 1] + g.xs[i]) / 4));
  edge.push(g.w);
  for (var k = 0; k < n; k++) {
    var near = [];
    for (var j = k - reach; j <= k + reach; j++) {
      var hr = hrs[j];
      near.push(hr ? [hr.h, hr.temp, hr.pp, mk.lbls[j] ? 1 : 0, mk.peak[j] ? 1 : 0] : null);
    }
    (function(x0, x1) {
      cols.push({ key: 'h:' + cid + ':' + k, x: x0, y: 0, w: x1 - x0, h: g.h, deps: [geo, near],
        draw: function(cx, dx, dy) { drawHourStrip(cx, env, c, hrs, g, dx, dy, { x0: x0, x1: x1 }); } });
    })(edge[k], edge[k + 1]);
  }
  return cols;
}

// Paint a card: opaque white, then its content at the texture's origin. Any
// hit zone a stdlib helper registers while painting (drawHeader's) is
// dropped: a texture is painted once, zones are render()'s, every frame.
function wxPaint(env, n) {
  return function(cx) {
    var hz = env.hitZone;
    env.hitZone = function() {};
    try {
      cx.setColor(THEME.bg);
      cx.fillRect(0, 0, n.w, n.h);
      cx.setColor(THEME.ink);
      n.draw(cx, -n.x, -n.y);
    } finally { env.hitZone = hz; }
  };
}

function wxTreeOf(env, m) {
  var ui = env.ui, kids = [];
  function card(n, parent) {
    var o = { key: n.key, x: n.x, y: n.y, w: n.w, h: n.h, z: 1, deps: n.deps,
              transition: WX_CUT, draw: wxPaint(env, n) };
    if (parent) o.parent = parent;
    return ui.canvas(o).enter(WX_REST);
  }
  var hd = m.header;
  if (hd) kids.push(card({ key: 'hdr', x: 0, y: 0, w: env.w, h: hd.h,
    deps: [env.w, hd.h, hd.title, hd.action ? hd.action.label : null, hd.backDown, hd.actDown],
    draw: function(cx) { wxDrawHeader(cx, env, hd); } }));
  for (var i = 0; i < m.nodes.length; i++) kids.push(card(m.nodes[i]));
  if (m.strip) {
    var st = m.strip, off = st.g.offs[st.page];
    // The strip's origin: a 2x2 invisible group anchored at its top-left
    // corner, which is strip (0, 0) on screen. The widget moves it (driven):
    // the reconciler only seeds it where the page is when it is first made.
    kids.push(ui.group({ key: 'hg:' + m.cid, x: -off, y: st.top, w: 2, h: 2, z: 1,
                         anchorX: 0, anchorY: 0, driven: 'all', transition: WX_CUT }).enter(WX_REST));
    for (var k = 0; k < m.cols.length; k++) kids.push(card(m.cols[k], st.gkey));
  }
  return ui.zstack({ key: 'wx' }, kids);
}

// The loading / offline / no-fix / no-cities bodies: rare, each with its own
// button, drawn straight into the frame under the header card.
function wxDrawBody(ctx, env, m) {
  var W = env.w, H = env.h, s = env.state, c = m.city, y = m.y;
  if (m.body === 'empty') {
    // No cities: a host that can't locate itself (Kindle), or the user
    // deleted them all.
    drawEmptyState(ctx, env, m.header.h, {
      title: 'No cities yet',
      body: canLocate(env)
        ? 'Add a city to see its forecast.'
        : 'This device can\'t look up its own location. Add a city to see its forecast.',
      action: { label: 'Add city', id: 'add_btn' },
      hint: netUnavailable(env) ? NET_OFFLINE_MSG + '. Forecasts need a connection.' : null
    });
  } else if (m.body === 'nofix') {
    // My Location never got a fix (no GPS permission, no network).
    drawEmptyState(ctx, env, y, {
      title: 'Can\'t find your location',
      body: c.error + '. Add a city by name instead.',
      action: { label: 'Add city', id: 'add_btn' }
    });
  } else if (m.body === 'loading') {
    ctx.setFont(FONT.body);
    centerText(ctx, c.error || (netUnavailable(env) ? NET_OFFLINE_MSG
      : (c.lat == null ? 'Finding your location...' : 'Loading...')), y + 40, W);
    // The raw transport text (c.errorDetail, "curl exit 6") goes to env.log
    // only, where fetchForCity already writes it: the screen keeps one line.
    if (c.error) {
      // A failed fetch is otherwise a dead end on touch-only phones (the
      // only reload was the 'r' key): offer Retry, and retry once a minute
      // by itself (each render refetches while there is no data).
      var rbW = uiTouchSize(env, 160, { min: 140, max: 280 }), rbH = uiTouchSize(env, 72, { min: 72, max: 110 });
      drawButton(ctx, env, 'Retry', Math.floor((W - rbW) / 2), y + 40 + uiSize(80, env, { min: 70, max: 140 }), rbW, rbH, 'retry_btn');
      env.timeout(60000);
    }
  }
}

// ==========================================================
module.exports = {
  name: 'app.weather',
  params: {},

  init(env) {
    ensureDefaults(env);
    env.state.view = 'weather';
  },

  // Input is handled here; render() is draw-only. Row ids index s.cities and
  // s.searchResults, which this handler reads directly.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      ensureDefaults(env);
      var s = env.state;
      if (s.view === 'list') return self._listInput(env);
      if (s.view === 'search') return self._searchInput(env);
      return self._weatherInput(env);
    });
  },

  _listInput: function(env) {
    var s = env.state;
    var hit = (env.input || {}).hit;
    if (backPressed(env)) { viewSlide(env, -1); s.view = 'weather'; return claimed(); }
    if (hit === 'add_btn') { viewSlide(env, 1); s.view = 'search'; s.searchBuf = ''; s.searchResults = []; return true; }
    if (hit && hit.indexOf('city_') === 0) {
      var ci = parseInt(hit.slice(5), 10);
      if (!s.cities[ci]) return false;
      viewSlide(env, -1);
      s.page = ci; s.view = 'weather';
      return true;
    }
    if (hit && hit.indexOf('del_') === 0) {
      var di = parseInt(hit.slice(4), 10);
      if (!s.cities[di] || s.cities[di].isLocal) return false;
      s.cities.splice(di, 1);
      if (s.page >= s.cities.length) s.page = Math.max(0, s.cities.length - 1);
      return true;
    }
    return pageListInput(env, { stateKey: 'listScroll' });
  },

  _searchInput: function(env) {
    var s = env.state;
    var hit = (env.input || {}).hit;
    if (backPressed(env)) { viewSlide(env, -1); s.view = s.cities.length ? 'list' : 'weather'; return claimed(); }
    if (hit && hit.indexOf('result_') === 0) {
      var r = (s.searchResults || [])[parseInt(hit.slice(7), 10)];
      if (!r) return false;
      s.cities.push({ name: r.name, lat: r.lat, lon: r.lon, current: null, daily: null, lastFetch: 0, error: null });
      s.page = s.cities.length - 1;
      viewSlide(env, -1);
      s.view = 'weather';
      return true;
    }
    var field = fieldInput(env, s, 'searchBuf', { id: 'search_field', focused: true });
    if (field.submitted && s.searchBuf.length > 0) { searchCity(env, s.searchBuf); return true; }
    return field.changed || pageListInput(env, { stateKey: 'resultScroll' }).changed;
  },

  // The hourly strip: chevrons, a drag on the strip, a fling on it. Returns
  // an onInput result when the event was the strip's, else null.
  _hourInput: function(env) {
    var g = env.cache('_hrGeom');
    if (!g) { _hrGest = null; return null; }
    var s = env.state, input = env.input || {};
    var page = s.hourPage || 0;
    var clampPage = function(p) { return Math.max(0, Math.min(g.pages - 1, p)); };
    if (input.hit === 'hr_prev' || input.hit === 'hr_next')
      return this._hourGo(env, g, clampPage(page + (input.hit === 'hr_next' ? 1 : -1)));
    if (g.pages < 2) return null;
    var drag = input.drag || {}, sw = input.swipe || {}, touch = input.touch || {};
    var gid = touch.gestureId || 0;
    if (_hrGest && (!gid || _hrGest.gid === gid)) {
      if (drag.active && !drag.ended && !sw.active && touch.type !== 'cancel') {
        _hrGest.dx = (drag.x || 0) - (drag.startX || 0);
        if (g.layered) hourMove(env, g, g.top, hourRubber(g, _hrGest.off0 - _hrGest.dx), 0, true);
        return { handled: true, repaint: false };
      }
      // Release (a dragend or the fling) or a cancel: settle on a page.
      var gs = _hrGest;
      _hrGest = null;
      spendGesture(env);
      if (touch.type === 'cancel') return this._hourGo(env, g, page);
      var dx = drag.startX != null && drag.x != null ? drag.x - drag.startX : gs.dx;
      var far = Math.abs(dx) >= Math.max(48, Math.round(env.w * 0.12));
      var np = page;
      if (sw.active ? sw.dir === 'left' : far && dx < 0) np = page + 1;
      else if (sw.active ? sw.dir === 'right' : far && dx > 0) np = page - 1;
      return this._hourGo(env, g, clampPage(np));
    }
    _hrGest = null;
    var y0 = drag.startY != null ? drag.startY : touch.downY;
    if (y0 == null || y0 < g.top || y0 >= g.top + g.h || gestureSpent(env)) return null;
    if (drag.active && !drag.ended && !sw.active) {
      var ddx = (drag.x || 0) - (drag.startX || 0), ddy = (drag.y || 0) - (drag.startY || 0);
      if (!(Math.abs(ddx) > 10 && Math.abs(ddx) > Math.abs(ddy) * 1.15)) return null;
      _hrGest = { gid: gid, off0: g.offs[page], dx: ddx };
      if (g.layered) hourMove(env, g, g.top, hourRubber(g, g.offs[page] - ddx), 0, true);
      return { handled: true, repaint: false };
    }
    // A fling too quick to report a drag.
    if (sw.active && (sw.dir === 'left' || sw.dir === 'right')) {
      spendGesture(env);
      return this._hourGo(env, g, clampPage(page + (sw.dir === 'left' ? 1 : -1)));
    }
    return null;
  },

  // Land the strip on page np: animated on VSYNC (the card slides, then one
  // render redraws the label), one refresh on e-ink.
  _hourGo: function(env, g, np) {
    var s = env.state, changed = np !== (s.hourPage || 0);
    s.hourPage = np;
    if (g.layered && env.layers) hourMove(env, g, g.top, g.offs[np], 220);
    return { handled: true, repaint: changed };
  },

  _weatherInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    if (handleBack(env)) return true;
    var hr = this._hourInput(env);
    if (hr) return hr;
    if (input.hit === 'add_btn') { viewSlide(env, 1); s.view = 'search'; s.searchBuf = ''; s.searchResults = []; return true; }
    if (input.key === 'l' || input.hit === 'list_btn') { viewSlide(env, 1); s.view = 'list'; return true; }
    if (input.key === 'r' || input.hit === 'retry_btn') {
      var cur = s.cities[s.page];
      if (cur) {
        cur.lastFetch = 0; cur.error = null; _inflight.delete(cur);
        if (cur.isLocal && cur.lat == null) _locState.delete(s);
        fetchForCity(env, s.page);
      }
      return true;
    }
    var before = s.page;
    var sw = input.swipe;
    if ((input.key === 'ArrowLeft' || (sw && sw.active && sw.dir === 'right') || input.hit === '_page_prev') && s.page > 0) s.page--;
    if ((input.key === 'ArrowRight' || (sw && sw.active && sw.dir === 'left') || input.hit === '_page_next') && s.page < s.cities.length - 1) s.page++;
    if (s.page !== before) s.hourPage = 0;
    return s.page !== before;
  },

  // The weather view as a retained tree (see "Retained tree" above). Null
  // when there is no layer engine, or in the Cities / Add City views, which
  // stay immediate: the cards of the weather view are then not declared and
  // the engine drops them; their textures stay cached by key, so coming back
  // binds them again without a repaint.
  layout(env) {
    if (!wxTree(env)) return null;
    wxPrepare(env);
    var cx = env._ctx;
    cx.save();
    var m = wxModel(cx, env, true);
    cx.restore();
    _wxFrame = { owner: wxOwner(env), m: m };
    if (m.view !== 'weather') return null;
    return wxTreeOf(env, m);
  },

  render(ctx, env) {
    var W = env.w, H = env.h, s = env.state;
    var tree = wxTree(env), m = null;
    if (tree && _wxFrame && _wxFrame.owner === wxOwner(env)) m = _wxFrame.m;
    _wxFrame = null;
    if (!m) {
      wxPrepare(env);
      ctx.save();
      m = wxModel(ctx, env, tree);
      ctx.restore();
    }

    if (m.view === 'list') { renderList(ctx, env); return; }
    if (m.view === 'search') { renderSearch(ctx, env); return; }

    // --- Weather view ---
    ctx.clear(THEME.bg); ctx.setColor(THEME.ink);
    var hd = m.header;
    if (tree) {
      // The header is a card; its zones are registered here, in drawHeader's
      // order (Back first, so a widget zone over that corner still wins).
      setAppTask(env, hd.title);
      env.hitZone(hd.bz.x, hd.bz.y, hd.bz.w, hd.bz.h, 'back_btn');
      if (hd.act) { var az = uiHeaderActionZone(env, hd.act); env.hitZone(az.x, az.y, az.w, az.h, hd.act.id); }
    } else {
      wxDrawHeader(ctx, env, hd);
      for (var i = 0; i < m.nodes.length; i++) {
        ctx.setColor(THEME.ink);
        m.nodes[i].draw(ctx, 0, 0);
      }
      if (m.strip) {
        _hrGest = null;
        var st = m.strip;
        ctx.clip(0, st.top, W, st.g.h);
        drawHourStrip(ctx, env, m.city, st.hrs, st.g, -st.g.offs[st.page], st.top, null);
        ctx.unclip();
      }
    }
    for (var z = 0; z < m.zones.length; z++) env.hitZone.apply(env, m.zones[z]);
    if (m.body) wxDrawBody(ctx, env, m);

    // Page indicator (Cities lives in the top bar)
    if (m.pager) drawPageIndicator(ctx, env, s.page, s.cities.length, PAD, H - GAP - 48, W - PAD * 2, 48);

    // Keep the strip's group on its page unless a finger is dragging it (or
    // a to() already sent it there).
    if (tree && m.strip && !_hrGest) {
      var sg = m.strip, want = sg.gkey + ':' + (-sg.g.offs[sg.page]) + ':' + sg.top;
      if (_hrCmd !== want) hourMove(env, sg.g, sg.top, sg.g.offs[sg.page], 0);
    }
  },

  destroy(env) {
    env.cancelTimers();
    _hrCmd = null; _hrGest = null; _wxFrame = null;
  }
};
