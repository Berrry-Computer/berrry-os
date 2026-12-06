var android = require('./_android.js');
var jobs = require('./_jobs.js');

// OS alarm id for the countdown timer (alarms use their own small ids).
var TIMER_ALARM_ID = 9001;

var TABS = ['Clock', 'Alarm', 'Timer', 'Stopwatch'];

// Header tab options with a font size every label fits at (bold, the
// selected look). The tab band is what's left of the row after Back, so on
// a narrow-for-its-DPI screen (1084 px at 420 dpi) FONT.body truncates
// "Stopwatch"; step down toward FONT.small, and if even that cuts a label,
// use the short set (Stopwatch -> Watch) at the largest size that fits.
var TABS_SHORT = ['Clock', 'Alarm', 'Timer', 'Watch'];
function tabHeaderOpts(env, selected, running, swRunning) {
  function mark(list) {
    var items = list.slice();
    if (running) items[2] = list[2] + ' \u2022';
    if (swRunning) items[3] = list[3] + ' \u2022';
    return items;
  }
  var items = mark(TABS);
  var hopts = { tabs: { items: items, selected: selected, idPrefix: 'tab_' } };
  var slots = uiHeaderSlots(env, null, hopts);
  if (!slots.tabs) return hopts;
  var cell = Math.floor(slots.tabs.w / items.length) - GAP * 2, M = _uiMeasurer(env);
  function fits(list, size) {
    M.font(size, 'bold');
    for (var i = 0; i < list.length; i++) if (M.measure(list[i]).width > cell) return false;
    return true;
  }
  var size;
  for (size = FONT.body; size >= FONT.small; size--) if (fits(items, size)) break;
  if (size < FONT.small) {
    items = mark(TABS_SHORT);
    for (size = FONT.body; size > FONT.small; size--) if (fits(items, size)) break;
    hopts.tabs.items = items;
  }
  if (size !== FONT.body) hopts.tabs.size = size;
  return hopts;
}
var nativeAlarmGeneration = 0, nativeAlarmBusy = false, alarmDigits = '';
function nativeClockAlert(env, method, args) {
  var generation = nativeAlarmGeneration;
  env.alarms[method](args).then(function() {
    if (generation === nativeAlarmGeneration) env.state.nativeAlarmError = null;
  }, function(error) {
    if (generation === nativeAlarmGeneration) env.state.nativeAlarmError = String(error);
  });
}
function nativeAlarmChange(env, method, args, after) {
  if (nativeAlarmBusy) return;
  nativeAlarmBusy = true; env.state.nativeAlarmError = null;
  var generation = nativeAlarmGeneration;
  env.alarms[method](args || {}).then(function(alarms) {
    if (generation !== nativeAlarmGeneration) return;
    nativeAlarmBusy = false; env.state.alarms = alarms;
    if (after) after();
  }, function(error) {
    if (generation !== nativeAlarmGeneration) return;
    nativeAlarmBusy = false; env.state.nativeAlarmError = String(error);
  });
}


function fitFont(ctx, text, maxSize, minSize, maxW) {
  var size = maxSize;
  while (size > minSize) {
    ctx.setFont(size);
    if (ctx.measureText(text).width <= maxW) break;
    size -= 2;
  }
  ctx.setFont(size);
  return size;
}

function fontHeight(ctx, size, sample) {
  ctx.setFont(size);
  var m = ctx.measureText(sample || 'Ag');
  return Math.max(size, m.height || 0);
}

// Settings' "Clock format" (data/settings.json), read once per render so the
// Clock never disagrees with Home. There is no Clock-local toggle any more.
var hour24Pref = false;

// Format hour:minute respecting the 12/24h preference.
function fmtHM(h, m, hour24) {
  if (hour24) return pad2(h) + ':' + pad2(m);
  var ap = h < 12 ? 'AM' : 'PM';
  var h12 = h % 12; if (h12 === 0) h12 = 12;
  return h12 + ':' + pad2(m) + ' ' + ap;
}

// "in 7h 30m" / "in 45m" until a future epoch-ms.
function fmtUntil(ms) {
  var mins = Math.max(0, Math.round((ms - Date.now()) / 60000));
  var h = Math.floor(mins / 60), m = mins % 60;
  if (h > 0) return 'in ' + h + 'h ' + m + 'm';
  return 'in ' + m + 'm';
}

// Next epoch-ms a hour:minute fires, honoring an optional allowed-weekday set
// (0=Sun..6=Sat; empty = any day). Mirrors _android.js nextAlarmTime so the UI
// "next alarm in …" line agrees with what the OS was actually armed for.
function nextFire(h, m, days) {
  var now = new Date();
  for (var i = 0; i < 8; i++) {
    var t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, h, m, 0, 0);
    if (t.getTime() <= now.getTime()) continue;
    if (!days || days.length === 0 || days.indexOf(t.getDay()) !== -1) return t.getTime();
  }
  return now.getTime() + 86400000;
}

// Repeat model: 'once' | 'daily' | 'weekdays'. Scheduling only needs the
// allowed-weekday set (empty = any day); 'once' vs 'daily' differ only in
// whether we re-arm after firing.
function alarmDays(a) {
  return a && a.repeat === 'weekdays' ? [1, 2, 3, 4, 5] : [];
}
function repeatLabel(repeat) {
  if (repeat === 'once') return 'Once';
  if (repeat === 'weekdays') return 'Weekdays';
  return 'Every day';
}
var REPEAT_OPTS = [
  { key: 'once', label: 'Once' },
  { key: 'daily', label: 'Every day' },
  { key: 'weekdays', label: 'Weekdays' }
];

// ── Microwave timer entry ──────────────────────────────────────────────
// One right-loading digit buffer (a string of digits). The last two digits
// are seconds, the next two minutes, the rest hours — exactly like punching a
// microwave keypad. No fields, no arrows, no tab.
function timerDigitsToSecs(d) {
  d = d || '';
  if (!d.length) return 0;
  var ss = parseInt(d.slice(-2) || '0', 10);
  var mm = parseInt(d.slice(-4, -2) || '0', 10);
  var hh = parseInt(d.slice(0, -4) || '0', 10);
  return hh * 3600 + mm * 60 + ss;
}
function timerDigitsToDisplay(d) {
  d = d || '';
  while (d.length < 4) d = '0' + d;
  var ss = d.slice(-2), mm = d.slice(-4, -2), hh = d.slice(0, -4);
  if (hh && parseInt(hh, 10) > 0) return parseInt(hh, 10) + ':' + mm + ':' + ss;
  return mm + ':' + ss;
}
function secsToTimerDigits(secs) {
  var hh = Math.floor(secs / 3600), mm = Math.floor((secs % 3600) / 60), ss = secs % 60;
  var d = hh > 0 ? (String(hh) + pad2(mm) + pad2(ss)) : (String(mm) + pad2(ss));
  return d.replace(/^0+/, '');
}

// One city per standard (non-DST) UTC offset from -11 to +14, west to east, so
// the picker reads geographically. ASCII names only (the font is ASCII-only).
var ZONES_PRESET = [
  { city: 'Pago Pago', offset: -11 },
  { city: 'Honolulu', offset: -10 },
  { city: 'Anchorage', offset: -9 },
  { city: 'LA', offset: -8 },
  { city: 'Denver', offset: -7 },
  { city: 'Chicago', offset: -6 },
  { city: 'New York', offset: -5 },
  { city: 'Santiago', offset: -4 },
  { city: 'St Johns', offset: -3.5 },
  { city: 'Buenos Aires', offset: -3 },
  { city: 'Noronha', offset: -2 },
  { city: 'Azores', offset: -1 },
  { city: 'UTC', offset: 0 },
  { city: 'London', offset: 0 },
  { city: 'Paris', offset: 1 },
  { city: 'Berlin', offset: 1 },
  { city: 'Kyiv', offset: 2 },
  { city: 'Cairo', offset: 2 },
  { city: 'Moscow', offset: 3 },
  { city: 'Istanbul', offset: 3 },
  { city: 'Tehran', offset: 3.5 },
  { city: 'Dubai', offset: 4 },
  { city: 'Kabul', offset: 4.5 },
  { city: 'Karachi', offset: 5 },
  { city: 'Mumbai', offset: 5.5 },
  { city: 'Kathmandu', offset: 5.75 },
  { city: 'Dhaka', offset: 6 },
  { city: 'Yangon', offset: 6.5 },
  { city: 'Bangkok', offset: 7 },
  { city: 'Singapore', offset: 8 },
  { city: 'Shanghai', offset: 8 },
  { city: 'Tokyo', offset: 9 },
  { city: 'Seoul', offset: 9 },
  { city: 'Adelaide', offset: 9.5 },
  { city: 'Sydney', offset: 10 },
  { city: 'Noumea', offset: 11 },
  { city: 'Auckland', offset: 12 },
  { city: 'Samoa', offset: 13 },
  { city: 'Kiritimati', offset: 14 }
];

// Quick timers + focus blocks (25/50m) — Pomodoro folded in as presets.
var TIMER_PRESETS = [
  { label: '5m', secs: 300 },
  { label: '10m', secs: 600 },
  { label: '25m', secs: 1500 },
  { label: '50m', secs: 3000 }
];

// Label for the timer job / ring screen: preset name if the length matches
// one, otherwise the formatted length ("Timer 25m", "Timer 1h 02m 00s").
function timerJobLabel(totalSecs) {
  for (var i = 0; i < TIMER_PRESETS.length; i++) {
    if (TIMER_PRESETS[i].secs === totalSecs) return 'Timer ' + TIMER_PRESETS[i].label;
  }
  return 'Timer ' + formatSec(totalSecs);
}

// Seconds left, derived from the absolute end time so leaving and returning
// (or a render that never ran while the screen was off) shows the truth.
function timerSecsLeft(s, now) {
  if (!s.timerEndsAt) return s.timerRemaining || 0;
  return Math.max(0, Math.ceil((s.timerEndsAt - now) / 1000));
}

// Start/resume the countdown: fix the end time, publish the background job,
// and arm an OS alarm so a screen-off phone still rings at endsAt.
function timerStart(env, s, secsLeft) {
  var now = Date.now();
  s.timerRemaining = secsLeft;
  s.timerEndsAt = now + secsLeft * 1000;
  s.timerRunning = true;
  s.timerLastTick = now;
  jobs.set(env, 'timer', {
    kind: 'timer', label: timerJobLabel(s.timerTotal || secsLeft),
    detail: formatSec(secsLeft), progress: null, state: 'running', wake: false,
    owner: 'app.clock@full()', meta: { endsAt: s.timerEndsAt }
  });
  if (env.alarms) nativeClockAlert(env, 'scheduleAt', {tag:'timer', at:s.timerEndsAt});
  else android.scheduleAlarmAt(env, TIMER_ALARM_ID, s.timerEndsAt, 'timer');
  env.timer(1000);
}

// Pause (keepRemaining) or reset: drop the job and the OS alarm.
function timerStop(env, s, keepRemaining) {
  if (s.timerRunning) s.timerRemaining = timerSecsLeft(s, Date.now());
  if (!keepRemaining) { s.timerRemaining = 0; s.timerTotal = 0; s.timerDigits = ''; }
  s.timerRunning = false;
  s.timerEndsAt = null;
  s.timerLastTick = null;
  jobs.remove(env, 'timer');
  if (env.alarms) nativeClockAlert(env, 'cancelAt', {tag:'timer'});
  else android.cancelAlarmAt(env, TIMER_ALARM_ID);
  env.cancelTimers();
}

// The countdown reached zero (seen by our own tick or by the OS alarm that
// foregrounded us): count the session and ring, whichever tab is showing.
function timerFinish(env, s) {
  var total = s.timerTotal || 0;
  s.timerRunning = false;
  s.timerEndsAt = null;
  s.timerLastTick = null;
  s.timerRemaining = 0;
  s.sessionsDone = (s.sessionsDone || 0) + 1;
  jobs.remove(env, 'timer');
  if (!s.alarmRinging) {
    s.alarmRinging = { timer: true, total: total, label: 'Timer finished' };
    s.alarmRingBuzzAt = 0;
  }
}

// Advance a running countdown from wall-clock time. Runs every render so the
// timer completes even while the Clock or Alarm tab is on screen.
function tickTimer(env, s) {
  if (!s.timerRunning) return;
  var now = Date.now();
  if (!s.timerEndsAt) s.timerEndsAt = now + (s.timerRemaining || 0) * 1000;  // pre-endsAt state
  s.timerRemaining = timerSecsLeft(s, now);
  s.timerLastTick = now;
  if (s.timerRemaining <= 0) timerFinish(env, s);
}

// A city's current wall time given its UTC offset (hours, may be fractional like
// +5.5). Works in whole minutes so half-hour zones are exact. dayDelta is -1/0/+1
// vs the local day.
function cityTime(now, offset) {
  var localOffset = -now.getTimezoneOffset() / 60;
  var total = now.getHours() * 60 + now.getMinutes() + Math.round((offset - localOffset) * 60);
  var dayDelta = Math.floor(total / 1440);
  var min = ((total % 1440) + 1440) % 1440;
  return { h: Math.floor(min / 60), m: min % 60, dayDelta: dayDelta };
}

// Round 4 header: Back, then Clock/Alarm/Timer as joined plain keys in the
// header row (the current tab on), one rule. A running timer marks its tab.
function drawTabBar(ctx, env, tab, running, swRunning) {
  return drawHeader(ctx, env, null, tabHeaderOpts(env, tab, running, swRunning));
}

// A section row drawn at y: a caps section label at the left, a plain 2px
// "+" key at the right, the rule under it. Returns height consumed.
function drawSectionHeader(ctx, env, title, hitId, y, caption) {
  var W = env.w;
  var pk = uiPx(env, 44);
  ctx.setColor(THEME.ink);
  var lx = drawCaps(ctx, env, title, PAD, y + Math.floor((pk - FONT.label) / 2));
  var kx = W - PAD - pk;
  // Optional plain caption (e.g. "Next in 7h 59m") right-aligned before the key.
  if (caption) {
    ctx.setFont(FONT.small);
    var cap = truncateText(ctx, caption, kx - GAP * 4 - lx);
    ctx.fillText(cap, kx - GAP * 2 - ctx.measureText(cap).width, midTextY(ctx, y, pk));
  }
  drawKey(ctx, env, null, kx, y, pk, pk, null, { draw: function(x0, y0, w0, h0) {
    var m = uiPx(env, 10);
    drawIcon(ctx, 'plus', x0 + m, y0 + m, w0 - m * 2, h0 - m * 2);
  } });
  // The key draws at its natural size; the tap target is a full touch slot.
  var touch = Math.max(pk, uiMinTouchPx(env));
  env.hitZone(W - PAD - touch, Math.max(0, y - Math.floor((touch - pk) / 2)), touch + PAD, touch, hitId);
  drawRule(ctx, env, y + pk + GAP);
  return pk + GAP + RULE;
}

// Cities not yet added, in preset order.
function availableZones(s) {
  var out = [];
  for (var i = 0; i < ZONES_PRESET.length; i++) {
    var taken = false;
    for (var j = 0; j < s.zones.length; j++) {
      if (s.zones[j].city === ZONES_PRESET[i].city) { taken = true; break; }
    }
    if (!taken) out.push(ZONES_PRESET[i]);
  }
  return out;
}

// Retained helpers. measure(): run fn with the widget's ctx for text metrics
// in layout() (save/restore, so render starts from the state it expects).
function measure(env, fn) {
  var c = env._ctx;
  c.save();
  try { return fn(c); } finally { c.restore(); }
}

// A retained card in widget coordinates: white under the old draw code (so
// text blends onto paper exactly as it did in the frame), its hit zones kept.
function clockCard(key, x, y, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true, deps: deps,
    transition: _UI_CUT,
    draw: function(c) {
      c.setColor(THEME.bg);
      c.fillRect(x, y, w, h);
      c.setColor(THEME.ink);
      draw(c);
    }
  }).enter({ opacity: 1, scale: 1 });
}

// What a managed text field draws besides its text: the caret and selection
// the stdlib keeps in env.cache.
function fieldDeps(env, id) {
  return [env.cache('_fieldSelection:' + id) || null, env.cache('_fieldCursor:' + id) || null];
}

function minuteKey() { return Math.floor(Date.now() / 60000); }

// Dedicated full-screen city picker: its own compact title, and each city shows
// the time there NOW (more useful than a raw UTC offset). The tab-bar chevron
// cancels it (handled in onInput).
function zonePickerTree(env, y, kids) {
  var W = env.w, H = env.h, s = env.state;
  var now = env.system.time;
  var available = availableZones(s);
  var top = y;
  y += FONT.section + GAP;
  y += RULE + GAP;
  var empty = available.length === 0;
  kids.push(clockCard('pickTitle', 0, top, W, (empty ? H : y) - top, [W, H, top, empty], function(ctx) {
    var y = top;
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.section);
    centerText(ctx, 'Add a city', y, W);
    y += FONT.section + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;
    if (empty) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'All cities added', y + GAP * 3, W);
    }
  }));
  if (empty) return;

  var pickerRowH = Math.max(uiTouchSize(env, 64, { min: 64, max: 88 }),
                            measure(env, function(c) { return fontHeight(c, FONT.body, 'Pago Pago'); }) + GAP * 3);
  kids.push(ui.pageList(env, {
    items: available.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: pickerRowH, stateKey: 'zoneScroll',
    version: [available, minuteKey(), hour24Pref],
    renderItem: function(idx, ix, iy, iw, ctx) {
      var z = available[idx];
      var t = cityTime(now, z.offset);
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body);
      var cityM = ctx.measureText(z.city);
      var textY = iy + Math.floor((pickerRowH - cityM.height) / 2);
      ctx.fillText(z.city, ix, textY);
      rightText(ctx, fmtHM(t.h, t.m, hour24Pref), textY, W);
      env.hitZone(ix, iy, W - PAD * 2, pickerRowH, 'addzone_' + idx);
      ctx.fillRect(ix, iy + pickerRowH - RULE, W - PAD * 2, RULE);
    }
  }));
}

// ── Clock tab ──
function clockTabTree(env, y, kids) {
  var W = env.w, H = env.h, s = env.state;

  if (s.addingZone) { zonePickerTree(env, y, kids); return; }

  var now = env.system.time;
  var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
  env.timer(Math.max(1000, msToNextMin));

  var hours = now.getHours();
  var minutes = now.getMinutes();
  var display = fmtHM(hours, minutes, hour24Pref);

  // Current time — the hero. FONT is already dpi-scaled, so on a screen that
  // is taller in density-independent units than the 800-line e-ink panel
  // (A142, Kindle, iPad portrait) a jumbo-sized face left the bottom half of
  // the screen empty. There the face gets a band of ~36% of the body height,
  // with the time sized to fill it (width permitting) and centered in it;
  // 600x800 and landscape tablets keep the natural layout.
  var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var months = MONTH_ABBR;
  var dateStr = days[now.getDay()] + ', ' + months[now.getMonth()] + ' ' + now.getDate();
  var dpH = H * 18 / FONT.body;
  var tall = dpH > 820;
  var band = tall ? Math.round((H - y) * 0.36) : 0;
  var heroMax = tall ? Math.max(FONT.jumbo, Math.min(FONT.jumbo * 2.4, Math.round(band * 0.42))) : FONT.jumbo;
  var dateMax = tall ? Math.round(FONT.body * 1.4) : FONT.body;
  var m = measure(env, function(ctx) {
    var heroSize = fitFont(ctx, display, heroMax, FONT.heading, W - PAD * (tall ? 4 : 2));
    ctx.setFont(heroSize, 'bold');
    var tm = ctx.measureText(display);
    var dateSize = fitFont(ctx, dateStr, dateMax, FONT.small, W - PAD * 2);
    return { heroSize: heroSize, tm: tm, dateSize: dateSize, dateH: textHeight(ctx),
             zoneRowH: fontHeight(ctx, FONT.body, 'Denver') };
  });
  var heroSize = m.heroSize, tm = m.tm, dateSize = m.dateSize, dateH = m.dateH;
  var faceH = tm.height + GAP * 2 + dateH;
  var bandTop = y;
  y += tall ? Math.max(GAP * 3, Math.floor((band - faceH) / 2)) : GAP * 3;
  var heroY = y;
  y += tm.height + GAP * 2;
  var dateY = y;
  y += dateH + GAP * 5;
  if (tall) y = Math.max(y, bandTop + band);

  // The face: its own card, repainted once a minute.
  kids.push(clockCard('face', 0, bandTop, W, y - bandTop,
    [display, dateStr, heroSize, dateSize, W, bandTop, heroY, dateY, y], function(ctx) {
    ctx.setFont(heroSize, 'bold');
    ctx.fillText(display, Math.floor((W - tm.width) / 2), heroY);
    // Date. The 12/24h choice lives in Settings (Clock format).
    ctx.setFont(dateSize);
    centerText(ctx, dateStr, dateY, W);
  }));

  // "Cities" section header (its own rule is the only separator — no second rule
  // boxing the label in) with the add-key at the right.
  var secY = y;
  y += uiPx(env, 44) + GAP + RULE;   // drawSectionHeader
  var empty = s.zones.length === 0;
  kids.push(clockCard('cities', 0, secY, W, (empty ? H : y) - secY, [W, H, secY, empty], function(ctx) {
    var y = secY + drawSectionHeader(ctx, env, 'Cities', 'add_zone', secY);
    if (empty) {
      drawEmptyState(ctx, env, y - PAD * 2, {
        title: 'No cities yet',
        body: 'Add a city to see its time next to yours.',
        action: { label: 'Add city', id: 'add_zone' }
      });
    }
  }));
  if (empty) return;

  // Zone list
  var zoneRowH = Math.max(uiPx(env, 64), uiMinTouchPx(env), m.zoneRowH + GAP * 3);
  kids.push(ui.pageList(env, {
    items: s.zones.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: zoneRowH, stateKey: 'zoneListScroll',
    version: [s.zones, minuteKey(), hour24Pref],
    renderItem: function(idx, ix, iy, iw, ctx) {
      var z = s.zones[idx];
      var t = cityTime(now, z.offset);
      var zoneHours = t.h, zoneMins = t.m, dayDelta = t.dayDelta;

      ctx.setFont(FONT.body);
      var cityM = ctx.measureText(z.city);
      var textY = iy + Math.floor((zoneRowH - cityM.height) / 2);
      ctx.fillText(z.city, ix, textY);

      // Round 4: X on the right margin, the time bold beside it, and the day
      // difference ("Tomorrow", a plain caption) left of the time.
      drawRowClose(ctx, env, iy, zoneRowH, 'delzone_' + idx);
      var rightEdge = W - PAD - uiPx(env, 28) - GAP * 3;
      var zoneTime = fmtHM(zoneHours, zoneMins, hour24Pref);
      ctx.setFont(FONT.body, 'bold');
      var ztm = ctx.measureText(zoneTime);
      var slotW = Math.max(ztm.width, ctx.measureText(hour24Pref ? '00:00' : '00:00 PM').width);
      ctx.fillText(zoneTime, rightEdge - ztm.width, textY);
      var dayStr = dayDelta > 0 ? 'Tomorrow' : (dayDelta < 0 ? 'Yesterday' : '');
      if (dayStr) {
        ctx.setFont(FONT.small);
        var dayW = ctx.measureText(dayStr).width;
        ctx.fillText(dayStr, rightEdge - slotW - GAP * 2 - dayW, textY + uiPx(env, 2));
      }

      ctx.fillRect(ix, iy + zoneRowH - RULE, W - PAD * 2, RULE);
    }
  }));
}

// ── Alarm tab ──
// Round 4 sizes for the Alarm/Timer bodies: keys keep a natural height (the
// touch floor, a little more), so a tall screen gives its extra height to
// air and content rather than to bigger keys.
function clockKeyH(env, base) {
  return Math.max(uiPx(env, base || 56), uiMinTouchPx(env));
}

// Edit alarm sub-screen: a caps section label, two digit keys (the focused
// one on), -/+ steppers, the label field, the repeat choice as joined keys,
// then Cancel / Save (Save is primary, black). One card: every control on it
// changes together.
function drawAlarmForm(ctx, env, y) {
  var W = env.w, H = env.h, s = env.state;
  y = sectionLabel(ctx, env, 'New alarm', y);
  y += GAP;

  var colonW = uiPx(env, 46);
  var digitW = Math.floor((W - PAD * 2 - colonW) / 2);
  var startX = PAD;
  var minX = startX + digitW + colonW;
  var digitFont = fitFont(ctx, '00', FONT.jumbo, FONT.heading, digitW - GAP * 3);
  ctx.setFont(digitFont, 'bold');
  var digitH = Math.max(uiPx(env, 104), textHeight(ctx) + PAD * 2);

  drawKey(ctx, env, s.alarmEditH, startX, y, digitW, digitH, null,
          { on: s.alarmEditField === 'hour', size: digitFont, bold: true });
  env.hitZone(startX, y, digitW, digitH, 'afield_hour');
  ctx.setFont(digitFont, 'bold');
  var cm = ctx.measureText(':');
  ctx.fillText(':', startX + digitW + Math.floor((colonW - cm.width) / 2), midTextY(ctx, y, digitH));
  drawKey(ctx, env, s.alarmEditM, minX, y, digitW, digitH, null,
          { on: s.alarmEditField === 'min', size: digitFont, bold: true });
  env.hitZone(minX, y, digitW, digitH, 'afield_min');
  y += digitH + GAP;

  // In 12h mode, show the resulting time so AM/PM is unambiguous.
  if (!hour24Pref) {
    ctx.setFont(FONT.small);
    centerText(ctx, fmtHM(parseInt(s.alarmEditH, 10), parseInt(s.alarmEditM, 10), false), y, W);
    y += textHeight(ctx) + GAP;
  }

  var stepH = clockKeyH(env, 52);
  var stepW = Math.floor((digitW - GAP) / 2);
  drawKey(ctx, env, '−', startX, y, stepW, stepH, 'ahour_down', { size: FONT.key });
  drawKey(ctx, env, '+', startX + digitW - stepW, y, stepW, stepH, 'ahour_up', { size: FONT.key });
  drawKey(ctx, env, '−', minX, y, stepW, stepH, 'amin_down', { size: FONT.key });
  drawKey(ctx, env, '+', minX + digitW - stepW, y, stepW, stepH, 'amin_up', { size: FONT.key });
  y += stepH + GAP * 3;

  // Label field (reset font: the digit keys left it at jumbo)
  var lblH = clockKeyH(env, 52);
  ctx.setFont(FONT.body);
  inputField(ctx, env, s, 'alarmLabel', {
    id: 'afield_label',
    focusKey: 'alarmEditField',
    focusValue: 'label',
    managed: true,
    x: PAD,
    y: y,
    w: W - PAD * 2,
    h: lblH,
    maxLen: 24,
    placeholder: 'Label (optional)'
  });
  y += lblH + GAP * 3;

  // Repeat: joined keys, the current choice on.
  y = sectionLabel(ctx, env, 'Repeat', y);
  var chipH = clockKeyH(env, 52);
  var repSel = 0, repIds = [], repLabels = [];
  for (var c = 0; c < REPEAT_OPTS.length; c++) {
    repLabels.push(REPEAT_OPTS[c].label);
    repIds.push('arep_' + REPEAT_OPTS[c].key);
    if ((s.alarmRepeat || 'daily') === REPEAT_OPTS[c].key) repSel = c;
  }
  drawSegmented(ctx, env, repLabels, PAD, y, W - PAD * 2, chipH, repSel, repIds);
  y += chipH + GAP * 4;

  var btnW = Math.floor((W - PAD * 2 - GAP * 2) / 2);
  var btnH = clockKeyH(env, 56);
  // Sit right under the form; on a short screen keep clear of the bottom.
  var btnY = Math.min(y, H - btnH - PAD);
  drawKey(ctx, env, 'Cancel', PAD, btnY, btnW, btnH, 'alarm_cancel', { size: FONT.body });
  drawKey(ctx, env, 'Save', W - PAD - btnW, btnY, btnW, btnH, 'alarm_save', { on: true, size: FONT.body });
}

function alarmTabTree(env, y, kids) {
  var W = env.w, H = env.h, s = env.state;

  if (s.alarmAdding) {
    var formY = y;
    kids.push(clockCard('alarmForm', 0, formY, W, H - formY,
      [s.alarmEditH, s.alarmEditM, s.alarmEditField, s.alarmLabel, s.alarmRepeat, hour24Pref,
       W, H, formY, fieldDeps(env, 'afield_label'), env.input.pressed],  // lint-render-input: allow
      function(ctx) { drawAlarmForm(ctx, env, formY); }));
    return;
  }

  // List mode: an Alarms section label with the next ring as a caption, a
  // plus key at the right.
  var nextMs = null;
  for (var ni = 0; ni < s.alarms.length; ni++) {
    var na = s.alarms[ni];
    if (!na.enabled) continue;
    var nf = nextFire(na.hour, na.minute, alarmDays(na));
    if (nextMs === null || nf < nextMs) nextMs = nf;
  }
  var caption = nextMs !== null ? 'Next ' + fmtUntil(nextMs)
    : (s.alarms.length ? 'All off' : null);
  var secY = y;
  y += uiPx(env, 44) + GAP + RULE;   // drawSectionHeader
  var empty = s.alarms.length === 0;
  kids.push(clockCard('alarmsHdr', 0, secY, W, (empty ? H : y) - secY, [caption, W, H, secY, empty], function(ctx) {
    var y = secY + drawSectionHeader(ctx, env, 'Alarms', 'add_alarm', secY, caption);
    if (empty) {
      var cy0 = y + Math.floor((H - y) / 2) - FONT.body;
      ctx.setFont(FONT.body);
      centerText(ctx, 'No alarms yet', cy0, W);
      ctx.setFont(FONT.small);
      centerText(ctx, 'Tap + to add one', cy0 + FONT.body + GAP, W);
    }
  }));
  if (empty) return;

  var lh = measure(env, function(ctx) {
    ctx.setFont(FONT.heading, 'bold');
    var t = textHeight(ctx);
    ctx.setFont(FONT.small);
    return [t, textHeight(ctx)];
  });
  var timeLineH = lh[0], subLineH = lh[1];
  var rowH = Math.max(uiPx(env, 84), uiMinTouchPx(env), timeLineH + subLineH + GAP * 4);
  var togW = uiPx(env, 72), togH = uiPx(env, 40);
  var closeLane = Math.max(uiPx(env, 28) + PAD, uiMinTouchPx(env));
  kids.push(ui.pageList(env, {
    items: s.alarms.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'alarmScroll',
    version: [s.alarms, hour24Pref],
    renderItem: function(j, ix, iy, iw, ctx) {
      var alarm = s.alarms[j];
      ctx.setColor(THEME.ink);

      // Bold time, then a plain caption: label . repeat.
      var sub = [];
      if (alarm.label) sub.push(alarm.label);
      sub.push(repeatLabel(alarm.repeat));
      var subStr = sub.join('  ' + String.fromCharCode(183) + '  ');
      var blockH = timeLineH + GAP + subLineH;
      var tTop = iy + Math.floor((rowH - blockH) / 2);
      ctx.setFont(FONT.heading, 'bold');
      ctx.fillText(fmtHM(alarm.hour, alarm.minute, hour24Pref), ix, tTop);

      // On/Off key (on = black), clear of the X lane on the right margin.
      var twX = W - closeLane - GAP - togW;
      var twY = iy + Math.floor((rowH - togH) / 2);
      ctx.setFont(FONT.small);
      ctx.fillText(truncateText(ctx, subStr, twX - GAP * 2 - ix), ix, tTop + timeLineH + GAP);
      drawKey(ctx, env, alarm.enabled ? 'On' : 'Off', twX, twY, togW, togH, null,
              { on: !!alarm.enabled, size: FONT.small });
      env.hitZone(twX - GAP, iy, togW + GAP * 2, rowH, 'atoggle_' + j);

      drawRowClose(ctx, env, iy, rowH, 'adel_' + j);

      ctx.fillRect(ix, iy + rowH - RULE, W - PAD * 2, RULE);
    }
  }));
}

// ── Timer (countdown + focus presets; Pomodoro folded in) ──
// The body above the Start/Reset row: the running/paused display, or the
// microwave entry with presets and keypad.
function drawTimerBody(ctx, env, y, btnY) {
  var W = env.w, H = env.h, s = env.state;

  if (s.timerRunning || s.timerRemaining > 0) {
    // Running/paused display: the bold hero, a square progress bar.
    var displaySecs = s.timerRemaining;
    var timeStr;
    if (displaySecs >= 3600) {
      timeStr = pad2(Math.floor(displaySecs / 3600)) + ':' + pad2(Math.floor((displaySecs % 3600) / 60)) + ':' + pad2(displaySecs % 60);
    } else {
      timeStr = pad2(Math.floor(displaySecs / 60)) + ':' + pad2(displaySecs % 60);
    }

    var barH = uiPx(env, 12);
    var barY = btnY - GAP * 4 - barH;
    var timeAreaH = barY - GAP - y;
    ctx.setFont(fitFont(ctx, timeStr, FONT.jumbo, FONT.heading, W - PAD * 2), 'bold');
    var runM = ctx.measureText(timeStr);
    ctx.fillText(timeStr, Math.floor((W - runM.width) / 2), y + Math.floor((timeAreaH - runM.height) / 2));
    ctx.setFont(FONT.small);
    centerText(ctx, s.timerRunning ? 'Running' : 'Paused', barY - GAP * 2 - textHeight(ctx), W);

    var progress = s.timerTotal > 0 ? 1 - s.timerRemaining / s.timerTotal : 0;
    var barW = W - PAD * 2;
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(PAD, barY, barW, barH);
    ctx.setLineWidth(1);
    if (progress > 0) ctx.fillRect(PAD, barY, Math.max(Math.floor(barW * progress), uiLine(env, 2)), barH);
  } else {
    // Edit mode: one microwave display. Type digits; they load from the right.
    var hasDigits = (s.timerDigits || '').length > 0;
    var disp = timerDigitsToDisplay(s.timerDigits);
    var hasPips = s.sessionsDone > 0;

    var presetH = clockKeyH(env, 52);
    var keyW = Math.floor((W - PAD * 2 - GAP * 2) / 3);
    var dispMaxW = W - PAD * 2 - uiPx(env, 64) * 2;
    var dispFont = fitFont(ctx, disp, FONT.jumbo, FONT.heading, dispMaxW);
    // The typed value is bold; the empty 00:00 placeholder stays regular.
    ctx.setFont(dispFont, hasDigits ? 'bold' : undefined);
    var dispH = textHeight(ctx);
    ctx.setFont(FONT.small);
    var hintH = textHeight(ctx);
    var pipsH = hasPips ? (GAP * 2 + uiPx(env, 10) + GAP + hintH) : 0;
    var fixedH = dispH + GAP + hintH + GAP * 3 + presetH + GAP * 2 + GAP * 3 + pipsH;
    var availH = (btnY - GAP * 2) - y;
    // Keypad keys: natural height (uiKeyHeight), squeezed only if the screen
    // is too short to fit the whole cluster.
    var keyH = Math.min(uiKeyHeight(env, keyW, { min: 44, max: 72 }),
                        Math.max(uiPx(env, 40), Math.floor((availH - fixedH) / 4)));
    var blockH = fixedH + keyH * 4;
    var dy = y + Math.max(GAP, Math.floor((availH - blockH) * 0.45));

    ctx.setFont(dispFont, hasDigits ? 'bold' : undefined);
    var dm = ctx.measureText(disp);
    var dispX = Math.floor((W - dm.width) / 2);
    ctx.fillText(disp, dispX, dy);

    // Backspace key to the right of the number (touch parity with the keyboard)
    if (hasDigits) {
      var bsSz = uiIconSize(env, 44, { min: 36, max: 56 });
      var bsX = dispX + dm.width + GAP * 2;
      var bsY = dy + Math.floor((dispH - bsSz) / 2);
      if (bsX + bsSz <= W - PAD) {
        drawIcon(ctx, 'delete', bsX, bsY, bsSz, bsSz);
        env.hitZone(bsX - GAP * 2, dy - GAP, bsSz + GAP * 4, dispH + GAP * 2, 'timer_bs');
      }
    }

    // Hint caption
    ctx.setFont(FONT.small);
    centerText(ctx, hasDigits ? 'h  m  s' : 'Type minutes, then seconds', dy + dispH + GAP, W);

    // Presets: plain keys
    var presetY = dy + dispH + GAP + hintH + GAP * 3;
    var presetW = Math.floor((W - PAD * 2 - GAP * (TIMER_PRESETS.length - 1)) / TIMER_PRESETS.length);
    for (var pr = 0; pr < TIMER_PRESETS.length; pr++) {
      var px = PAD + pr * (presetW + GAP);
      drawKey(ctx, env, TIMER_PRESETS[pr].label, px, presetY, presetW, presetH, 'tpreset_' + pr, { size: FONT.body });
    }

    // Keypad: calculator-style plain keys, digits at the key size.
    var keyY = presetY + presetH + GAP * 3;
    var keys = ['1','2','3','4','5','6','7','8','9','Clear','0','Del'];
    for (var ki = 0; ki < keys.length; ki++) {
      var isDigit = keys[ki].length === 1;
      drawKey(ctx, env, keys[ki], PAD + (ki % 3) * (keyW + GAP), keyY + Math.floor(ki / 3) * (keyH + GAP), keyW, keyH,
              'timer_key_' + keys[ki], { size: isDigit ? FONT.key : FONT.body });
    }

    // Focus tally: completed timers today, as small square pips.
    if (hasPips) {
      var pipsY = keyY + 4 * (keyH + GAP) + GAP;
      var n = Math.min(s.sessionsDone, 12);
      var pipS = uiPx(env, 10), pipGap = uiPx(env, 18);
      var rowW = (n - 1) * pipGap + pipS;
      var px0 = Math.floor((W - rowW) / 2);
      for (var k = 0; k < n; k++) ctx.fillRect(px0 + k * pipGap, pipsY, pipS, pipS);
      ctx.setFont(FONT.small);
      centerText(ctx, s.sessionsDone + ' done today', pipsY + pipS + GAP, W);
    }
  }
}

// Body and the Start/Reset row are separate cards: a running countdown
// repaints the body each second, the keys only when their state changes.
function timerTabTree(env, y, kids) {
  var W = env.w, H = env.h, s = env.state;
  var pressed = env.input.pressed;  // lint-render-input: allow

  var btnH = clockKeyH(env, 64);
  var btnY = H - btnH - Math.max(PAD * 2, uiFooterBottomPad(env) + PAD);
  var bodyY = y;
  kids.push(clockCard('timerBody', 0, bodyY, W, btnY - bodyY,
    [s.timerRunning, s.timerRemaining, s.timerTotal, s.timerDigits, s.sessionsDone, W, H, bodyY, btnY, pressed],
    function(ctx) { drawTimerBody(ctx, env, bodyY, btnY); }));

  // Start is primary (black) only when there's a time to start; otherwise a
  // plain key, so the screen doesn't promise an action that no-ops.
  var btnW = Math.floor((W - PAD * 2 - GAP * 2) / 2);
  var startLabel = s.timerRunning ? 'Pause' : 'Start';
  var canStart = s.timerRunning || s.timerRemaining > 0 || timerDigitsToSecs(s.timerDigits) > 0;
  kids.push(clockCard('timerKeys', 0, btnY, W, btnH, [startLabel, !!canStart, W, btnY, btnH, pressed], function(ctx) {
    drawKey(ctx, env, startLabel, PAD, btnY, btnW, btnH, 'timer_start', { on: !!canStart, size: FONT.body });
    drawKey(ctx, env, 'Reset', W - PAD - btnW, btnY, btnW, btnH, 'timer_reset', { size: FONT.body });
  }));
}

// Stopwatch: hero time, Lap/Reset + Start/Stop keys, laps paged below.
// Elapsed is wall-clock (startedAt), so it keeps counting while the app is
// in the background; the 1s render tick is armed in the frame prelude. The
// time is its own card, so a tick repaints only it.
function stopwatchTabTree(env, y, kids) {
  var W = env.w, H = env.h, s = env.state;
  var elapsed = s.swElapsed + (s.swRunning ? Date.now() - s.swStartedAt : 0);
  var small = H < 360;
  y += small ? GAP : GAP * 4;

  var timeStr = formatHMS(elapsed);
  var tf = measure(env, function(ctx) {
    var f = fitFont(ctx, timeStr, FONT.jumbo, FONT.heading, W - PAD * 2);
    ctx.setFont(f, 'bold');
    return [f, textHeight(ctx)];
  });
  var timeY = y;
  y += tf[1] + (small ? GAP : GAP * 4);
  kids.push(clockCard('swTime', 0, timeY, W, y - timeY, [timeStr, tf[0], W, timeY, y], function(ctx) {
    ctx.setFont(tf[0], 'bold');
    centerText(ctx, timeStr, timeY, W);
  }));

  var btnH = clockKeyH(env, 64);
  var btnW = Math.floor((W - PAD * 2 - GAP * 2) / 2);
  var keysY = y;
  y += btnH + GAP;
  var hint = !small && env.system && env.system.hardwareKeyboard;
  if (hint) y += measure(env, function(ctx) { ctx.setFont(FONT.small); return textHeight(ctx); });
  y += GAP * 3;
  kids.push(clockCard('swKeys', 0, keysY, W, y - keysY,
    [s.swRunning, !!hint, W, keysY, y, env.input.pressed], function(ctx) {  // lint-render-input: allow
    var y = keysY;
    drawKey(ctx, env, s.swRunning ? 'Lap' : 'Reset', PAD, y, btnW, btnH,
            s.swRunning ? 'sw_lap' : 'sw_reset', { size: FONT.body });
    drawKey(ctx, env, s.swRunning ? 'Stop' : 'Start', W - PAD - btnW, y, btnW, btnH,
            'sw_startstop', { on: !s.swRunning, size: FONT.body });
    y += btnH + GAP;
    if (hint) {
      ctx.setFont(FONT.small);
      centerText(ctx, s.swRunning ? 'L to lap, Enter to stop' : 'Enter to start, R to reset', y, W);
    }
  }));

  var laps = s.swLaps || [];
  if (!laps.length || H - y < 60) return;
  var labelY = y;
  y = labelY + FONT.label + GAP;   // sectionLabel
  y = y + RULE + GAP;              // drawRule
  kids.push(clockCard('swLapsHdr', 0, labelY, W, y - labelY, [laps.length, W, labelY], function(ctx) {
    var ly = sectionLabel(ctx, env, 'Laps', labelY, { right: laps.length + (laps.length === 1 ? ' lap' : ' laps') });
    drawRule(ctx, env, ly);
  }));
  var rowH = Math.max(uiPx(env, 56),
                      measure(env, function(ctx) { ctx.setFont(FONT.body); return textHeight(ctx); }) + GAP * 3);
  kids.push(ui.pageList(env, {
    items: laps.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH,
    stateKey: 'swLapScroll', version: [laps],
    renderItem: function(i, ix, iy, iw, ctx) {
      var real = laps.length - 1 - i;
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body);
      var ty = midTextY(ctx, iy, rowH);
      ctx.fillText('Lap ' + (real + 1), ix, ty);
      ctx.setFont(FONT.body, 'bold');
      var lapTime = formatMs(laps[real]);
      var ltw = ctx.measureText(lapTime).width;
      ctx.fillText(lapTime, ix + iw - ltw, ty);
      if (real > 0) {
        var delta = laps[real] - laps[real - 1];
        var dstr = '+' + formatMs(Math.max(0, delta));
        ctx.setFont(FONT.small);
        var dw = ctx.measureText(dstr).width;
        ctx.fillText(dstr, ix + iw - ltw - GAP * 3 - dw, midTextY(ctx, iy, rowH));
      }
      ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
    }
  }));
}

// The whole screen (not the ring overlay, which stays immediate): the tab
// bar header, the iOS alarm notice, the current tab.
function clockTree(env) {
  var s = env.state;
  var hopts = tabHeaderOpts(env, s.tab, s.timerRunning, s.swRunning);
  var kids = [ui.header(env, null, hopts)];
  var y = uiHeaderSlots(env, null, hopts).top;
  if (env.alarms && ((s.tab === 1 || s.tab === 2) || s.nativeAlarmError)) {
    var imported = s.alarms.some(function(a) { return a.imported; });
    var notice = s.nativeAlarmError || (nativeAlarmBusy ? 'Saving/loading alarms...' : imported ? 'Imported alarms are off; enable to schedule' : 'Alerts follow iOS notification settings');
    var ny = y;
    y += FONT.small + GAP * 2;
    kids.push(clockCard('notice', 0, ny, env.w, y - ny, [notice, env.w, ny], function(ctx) {
      ctx.setFont(FONT.small);
      centerText(ctx, truncateText(ctx, notice, env.w - PAD*2), ny+GAP, env.w);
    }));
  }

  if (s.tab === 0) clockTabTree(env, y, kids);
  else if (s.tab === 1) alarmTabTree(env, y, kids);
  else if (s.tab === 3) stopwatchTabTree(env, y, kids);
  else timerTabTree(env, y, kids);
  return ui.zstack({ key: 'clock' }, kids);
}

// ── Alarm firing (foreground only — the OS has no background scheduler) ──
function checkAlarms(env) {
  var s = env.state;
  var now = env.system.time;
  var key = pad2(now.getHours()) + ':' + pad2(now.getMinutes());

  // Snooze elapsed → ring again
  if (!s.alarmRinging && s.snoozeAt && Date.now() >= s.snoozeAt) {
    s.alarmRinging = s.snoozeAlarm || { hour: now.getHours(), minute: now.getMinutes() };
    s.snoozeAt = null;
    s.alarmRingBuzzAt = 0;
  }

  // Scheduled alarm matches the current minute and an allowed weekday → ring
  // (once per minute). Mirrors the OS schedule; the day check keeps a
  // Weekdays alarm silent on the weekend if the app is open.
  if (!s.alarmRinging && s.alarmFiredKey !== key) {
    var today = now.getDay();
    for (var i = 0; i < s.alarms.length; i++) {
      var a = s.alarms[i];
      if (env.alarms && a.nextFire && a.nextFire*1000 > Date.now()) continue;
      if (!a.enabled || pad2(a.hour) + ':' + pad2(a.minute) !== key) continue;
      var days = alarmDays(a);
      if (days.length && days.indexOf(today) === -1) continue;
      s.alarmRinging = { hour: a.hour, minute: a.minute, id: a.id, repeat: a.repeat, label: a.label };
      s.alarmFiredKey = key;
      s.alarmRingBuzzAt = 0;
      if (a.repeat === 'once') a.enabled = false;
      break;
    }
  }

  // Clear the per-minute guard once the minute rolls over
  if (s.alarmFiredKey && s.alarmFiredKey !== key) s.alarmFiredKey = null;
}

function renderAlarmRing(ctx, env) {
  var W = env.w, H = env.h, s = env.state;
  env.timer(1500);

  ctx.clear(THEME.bg);
  ctx.setColor(THEME.ink);

  // Round 4: a caps label over the bold jumbo time, the alarm's label as
  // plain body text, then Snooze (plain) / Dismiss (primary, black).
  var a = s.alarmRinging;
  var label = a.timer ? 'Timer' : 'Alarm';
  var ly = Math.floor(H * 0.22);
  drawCaps(ctx, env, label, Math.floor((W - capsWidth(ctx, env, label)) / 2), ly);

  var timeStr = a.timer ? formatSec(a.total || 0) : fmtHM(a.hour, a.minute, hour24Pref);
  ctx.setFont(fitFont(ctx, timeStr, FONT.jumbo, FONT.heading, W - PAD * 2), 'bold');
  var tm = ctx.measureText(timeStr);
  var ty = ly + FONT.label + GAP * 3;
  ctx.fillText(timeStr, Math.floor((W - tm.width) / 2), ty);
  var by = ty + tm.height + GAP * 4;

  // Label (if any) tells you which alarm this is
  if (a.label) {
    ctx.setFont(FONT.body);
    centerText(ctx, truncateText(ctx, a.label, W - PAD * 2), ty + tm.height + GAP * 2, W);
    by += textHeight(ctx) + GAP * 2;
  }

  var btnH = clockKeyH(env, 64);
  var btnW = Math.floor((W - PAD * 2 - GAP * 2) / 2);
  by = Math.max(by + GAP * 4, Math.floor(H * 0.5));
  if (a.timer) {
    // A finished countdown has nothing to snooze: one wide Dismiss.
    drawKey(ctx, env, 'Dismiss', PAD, by, W - PAD * 2, btnH, 'alarm_dismiss', { on: true, size: FONT.body });
  } else {
    drawKey(ctx, env, 'Snooze 5 min', PAD, by, btnW, btnH, 'alarm_snooze', { size: FONT.body });
    drawKey(ctx, env, 'Dismiss', W - PAD - btnW, by, btnW, btnH, 'alarm_dismiss', { on: true, size: FONT.body });
  }

  // Re-buzz every ~2.5s. Done LAST so a vibrator/JNI hiccup can never abort the
  // frame before the alert is drawn (a blank alarm screen is the worst failure).
  if (s.alarmRinging && (!s.alarmRingBuzzAt || Date.now() - s.alarmRingBuzzAt > 2500)) {
    android.vibratePattern(env, [0, 500, 300, 500]);
    s.alarmRingBuzzAt = Date.now();
  }
}

module.exports = {
  name: 'app.clock',
  params: {},

  init(env) {
    nativeAlarmGeneration++; nativeAlarmBusy = false; alarmDigits = '';
    initState(env, {
      tab: 0,
      // Clock
      zones: [],
      addingZone: false,
      zoneScroll: 0,
      zoneListScroll: 0,
      // Alarm
      alarms: [],
      alarmNextId: 1,
      alarmAdding: false,
      alarmEditH: '08',
      alarmEditM: '00',
      alarmEditField: 'hour',
      alarmLabel: '',
      alarmRepeat: 'daily',
      alarmScroll: 0,
      alarmRinging: null,
      alarmFiredKey: null,
      alarmRingBuzzAt: 0,
      snoozeAt: null,
      snoozeAlarm: null,
      // Timer (Pomodoro folded in via focus presets + session pips)
      timerDigits: '2500',
      timerRemaining: 0,
      timerTotal: 0,
      timerRunning: false,
      timerLastTick: null,
      timerEndsAt: null,
      sessionsDone: 0,
      // Stopwatch (was the standalone app.stopwatch)
      swElapsed: 0,
      swRunning: false,
      swStartedAt: null,
      swLaps: [],
      swLapScroll: 0
    });

    // Migrate alarms saved before they had ids, then (re)arm enabled ones so
    // the schedule self-heals whenever the clock app is opened.
    var s = env.state;
    // A countdown that was running when the process died: pick it up from the
    // saved end time, or from the old per-tick fields, and re-publish the job.
    if (s.timerRunning) {
      if (!s.timerEndsAt) s.timerEndsAt = (s.timerLastTick || Date.now()) + (s.timerRemaining || 0) * 1000;
      if (s.timerEndsAt > Date.now()) {
        jobs.set(env, 'timer', {
          kind: 'timer', label: timerJobLabel(s.timerTotal || s.timerRemaining || 0),
          detail: formatSec(timerSecsLeft(s, Date.now())), progress: null, state: 'running',
          wake: false, owner: 'app.clock@full()', meta: { endsAt: s.timerEndsAt }
        });
      }
    }
    for (var i = 0; i < s.alarms.length; i++) {
      var a = s.alarms[i];
      if (a.id == null) a.id = s.alarmNextId++;
      if (a.label == null) a.label = '';
      if (a.repeat == null) a.repeat = 'daily';   // pre-repeat alarms were daily
      if (a.enabled && !env.alarms) android.scheduleAlarm(env, a.id, a.hour, a.minute, alarmDays(a));
    }
    if (env.alarms) nativeAlarmChange(env, 'list', {legacy:s.alarms});
  },

  // Input is handled here; the render*() helpers are draw-only. Every control
  // already carries a stable hitZone id, so none of this needs layout.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    var hit = input.hit;

    if (s.alarmRinging) return this._ringInput(env);

    // Back — exit sub-screens first, then leave the app.
    // A sub-screen dismissal must CLAIM, or the unclaimed Back also pops the
    // nav stack and the whole app leaves along with the sub-screen. At the top
    // level we claim nothing and the runtime pops — calling env.back() here as
    // well would pop twice.
    if (input.key === 'Escape' || input.key === 'Back' || hit === 'back_btn') {
      if (s.addingZone) { s.addingZone = false; return claimed(); }
      if (s.alarmAdding) { s.alarmAdding = false; return claimed(); }
      return true;
    }

    for (var t = 0; t < TABS.length; t++) {
      if (hit === 'tab_' + t) {
        // The content under the tab bar slides toward the tab picked.
        if (t !== s.tab) viewSlide(env, t > s.tab ? 1 : -1,
          { y: uiHeaderSlots(env, null, tabHeaderOpts(env, s.tab, s.timerRunning, s.swRunning)).top });
        s.tab = t; return true;
      }
    }

    if (s.addingZone) return this._zonePickerInput(env);
    if (s.tab === 0) return this._clockInput(env);
    if (s.tab === 1) return this._alarmInput(env);
    if (s.tab === 3) return this._stopwatchInput(env);
    return this._timerInput(env);
  },

  _zonePickerInput: function(env) {
    var s = env.state;
    var hit = env.input.hit;
    if (!hit || hit.indexOf('addzone_') !== 0) return pageListInput(env, { stateKey: 'zoneScroll' });
    var available = availableZones(s);
    var k = parseInt(hit.slice(8), 10);
    if (!available[k]) return false;
    s.zones.push({ city: available[k].city, offset: available[k].offset });
    s.addingZone = false;
    return true;
  },

  _clockInput: function(env) {
    var s = env.state;
    var hit = env.input.hit;
    if (hit === 'add_zone') { s.addingZone = true; s.zoneScroll = 0; return true; }
    if (hit && hit.indexOf('delzone_') === 0) {
      var d = parseInt(hit.slice(8), 10);
      if (s.zones[d]) { s.zones.splice(d, 1); return true; }
    }
    return pageListInput(env, { stateKey: 'zoneListScroll' });
  },

  _alarmInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    var hit = input.hit;

    if (s.alarmAdding) {
      if (hit === 'alarm_cancel' || input.key === 'Escape') { s.alarmAdding = false; return true; }
      if (hit === 'alarm_save' || (input.key === 'Enter' && s.alarmEditField !== 'label')) {
        var h = parseInt(s.alarmEditH, 10);
        var m = parseInt(s.alarmEditM, 10);
        if (!isNaN(h) && !isNaN(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
          if (env.alarms) {
            nativeAlarmChange(env, 'add', {hour:h, minute:m, label:(s.alarmLabel || '').trim(), repeat:s.alarmRepeat || 'daily'}, function() { s.alarmAdding = false; });
            return true;
          }
          var id = s.alarmNextId++;
          var al = { id: id, hour: h, minute: m, enabled: true,
                     label: (s.alarmLabel || '').trim(), repeat: s.alarmRepeat || 'daily' };
          s.alarms.push(al);
          s.alarms.sort(function(a, b) { return a.hour * 60 + a.minute - (b.hour * 60 + b.minute); });
          android.scheduleAlarm(env, id, h, m, alarmDays(al));
        }
        s.alarmAdding = false;
        return true;
      }

      // Focus routing: tap a field; Tab cycles hour -> min -> label.
      if (hit === 'afield_hour') { alarmDigits = ''; s.alarmEditField = 'hour'; return true; }
      if (hit === 'afield_min') { alarmDigits = ''; s.alarmEditField = 'min'; return true; }
      if (hit === 'afield_label') { s.alarmEditField = 'label'; return true; }
      if (input.key === 'Tab') {
        alarmDigits = '';
        s.alarmEditField = s.alarmEditField === 'hour' ? 'min'
          : (s.alarmEditField === 'min' ? 'label' : 'hour');
        return true;
      }
      for (var rp = 0; rp < REPEAT_OPTS.length; rp++) {
        if (hit === 'arep_' + REPEAT_OPTS[rp].key) { s.alarmRepeat = REPEAT_OPTS[rp].key; return true; }
      }

      if (hit === 'ahour_up' || hit === 'ahour_down' || hit === 'amin_up' || hit === 'amin_down') {
        alarmDigits = '';
        var hour = hit.indexOf('ahour_') === 0, up = hit.slice(-2) === 'up';
        s.alarmEditField = hour ? 'hour' : 'min';
        var key = hour ? 'alarmEditH' : 'alarmEditM', limit = hour ? 24 : 60;
        s[key] = pad2((parseInt(s[key], 10) + (up ? 1 : limit - 1)) % limit); return true;
      }
      if (s.alarmEditField === 'label') {
        var lf = fieldInput(env, s, 'alarmLabel', {
          id: 'afield_label', focusKey: 'alarmEditField', focusValue: 'label', maxLen: 24
        });
        return lf.changed || lf.submitted;
      }

      // Hour/minute digit entry.
      if (input.text && /^\d+$/.test(input.text)) {
        for (var d=0;d<input.text.length;d++) {
          alarmDigits = alarmDigits.length >= 2 ? input.text[d] : alarmDigits + input.text[d];
          var limit = s.alarmEditField === 'hour' ? 23 : 59;
          if (parseInt(alarmDigits,10) > limit) alarmDigits = input.text[d];
          s[s.alarmEditField === 'hour' ? 'alarmEditH' : 'alarmEditM'] = pad2(parseInt(alarmDigits,10));
        }
        return true;
      }
      if (input.key === 'Backspace') {
        alarmDigits = '';
        if (s.alarmEditField === 'hour') s.alarmEditH = '00';
        else s.alarmEditM = '00';
        return true;
      }
      return false;
    }

    // List mode
    if (hit === 'add_alarm' || input.text === '+') {
      s.alarmAdding = true;
      alarmDigits = '';
      s.alarmEditH = '08';
      s.alarmEditM = '00';
      s.alarmEditField = 'hour';
      s.alarmLabel = '';
      s.alarmRepeat = 'daily';
      return true;
    }
    if (hit && hit.indexOf('atoggle_') === 0) {
      var ti = parseInt(hit.slice(8), 10);
      var at = s.alarms[ti];
      if (!at) return false;
      if (env.alarms) { nativeAlarmChange(env, 'toggle', {id:at.id, enabled:!at.enabled}); return true; }
      at.enabled = !at.enabled;
      if (at.enabled) android.scheduleAlarm(env, at.id, at.hour, at.minute, alarmDays(at));
      else android.cancelAlarm(env, at.id);
      return true;
    }
    if (hit && hit.indexOf('adel_') === 0) {
      var di = parseInt(hit.slice(5), 10);
      if (!s.alarms[di]) return false;
      if (env.alarms) { nativeAlarmChange(env, 'remove', {id:s.alarms[di].id}); return true; }
      android.cancelAlarm(env, s.alarms[di].id);
      s.alarms.splice(di, 1);
      return true;
    }
    return pageListInput(env, { stateKey: 'alarmScroll' });
  },

  _stopwatchInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    var hit = input.hit;
    if (hit === 'sw_startstop' || input.key === 'Enter' || input.key === ' ') {
      if (s.swRunning) {
        s.swElapsed += Date.now() - s.swStartedAt;
        s.swStartedAt = null;
        s.swRunning = false;
      } else {
        s.swStartedAt = Date.now();
        s.swRunning = true;
      }
      return true;
    }
    if ((hit === 'sw_lap' || input.text === 'l') && s.swRunning) {
      s.swLaps.push(s.swElapsed + (Date.now() - s.swStartedAt));
      return true;
    }
    if ((hit === 'sw_reset' || input.text === 'r') && !s.swRunning) {
      s.swElapsed = 0; s.swStartedAt = null; s.swLaps = []; s.swLapScroll = 0;
      return true;
    }
    return pageListInput(env, { stateKey: 'swLapScroll' });
  },

  _timerInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    var hit = input.hit;

    if (hit === 'timer_start') {
      if (s.timerRunning) {
        timerStop(env, s, true);
      } else if (s.timerRemaining > 0) {
        timerStart(env, s, s.timerRemaining);
      } else {
        var secs = timerDigitsToSecs(s.timerDigits);
        if (secs > 0) {
          s.timerTotal = secs;
          timerStart(env, s, secs);
        }
      }
      return true;
    }
    if (hit === 'timer_reset') {
      timerStop(env, s, false);
      return true;
    }
    if (hit && hit.indexOf('tpreset_') === 0 && !s.timerRunning) {
      var p = parseInt(hit.slice(8), 10);
      if (!TIMER_PRESETS[p]) return false;
      s.timerDigits = secsToTimerDigits(TIMER_PRESETS[p].secs);
      s.timerRemaining = 0;
      return true;
    }
    if (hit && hit.indexOf('timer_key_') === 0 && !s.timerRunning && !s.timerRemaining) {
      var digit = hit.slice(10);
      if (digit === 'Clear') s.timerDigits = '';
      else if (digit === 'Del') s.timerDigits = (s.timerDigits || '').slice(0,-1);
      else if (/^\d$/.test(digit) && (s.timerDigits || '').length < 6) s.timerDigits = (s.timerDigits || '') + digit;
      return true;
    }
    if (hit === 'timer_bs') { s.timerDigits = (s.timerDigits || '').slice(0, -1); return true; }

    // Microwave digit entry (only when idle).
    if (!s.timerRunning && s.timerRemaining === 0) {
      if (input.text && input.text >= '0' && input.text <= '9') {
        var nd = (s.timerDigits || '') + input.text;
        if (nd === '0') nd = '';                 // leading zero is a no-op
        if (nd.length <= 6) s.timerDigits = nd;  // cap at H H : M M : S S
        return true;
      }
      if (input.key === 'Backspace') { s.timerDigits = (s.timerDigits || '').slice(0, -1); return true; }
      if (input.key === 'Enter') {
        var startSecs = timerDigitsToSecs(s.timerDigits);
        if (startSecs > 0) {
          s.timerTotal = startSecs;
          timerStart(env, s, startSecs);
        }
        return true;
      }
    }
    return false;
  },

  _ringInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    var a = s.alarmRinging;
    if (env.haptics && (input.hit === 'alarm_snooze' || input.hit === 'alarm_dismiss' || input.key === 'Escape' || input.key === 'Enter')) env.haptics.stop();
    if (input.hit === 'alarm_snooze' && !(a && a.timer)) {
      s.snoozeAlarm = a;
      s.snoozeAt = Date.now() + 5 * 60 * 1000;
      if (env.alarms) nativeClockAlert(env, 'scheduleAt', {tag:'snooze', at:s.snoozeAt});
      s.alarmRinging = null;
      android.clearAlarmMode(env); // let the device re-lock until snooze re-fires
      return true;
    }
    if (input.hit === 'alarm_dismiss' || input.key === 'Escape' || input.key === 'Enter') {
      // A 'once' alarm is already switched off; drop any stale OS alarm.
      if (env.alarms) nativeClockAlert(env, 'cancelAt', {tag:a && a.timer ? 'timer' : 'snooze'});
      else if (a && a.repeat === 'once' && a.id != null) android.cancelAlarm(env, a.id);
      s.alarmRinging = null;
      s.snoozeAt = null;
      s.snoozeAlarm = null;
      android.clearAlarmMode(env); // drop over-lock + wakelock; allow sleep
      // claimed(), not true: silencing the alarm with Escape must not ALSO
      // pop the nav stack. The ring screen is checked before the Back branch
      // in _handleInput, so this is the only handler that sees it.
      return claimed();
    }
    return false;
  },

  // Per-frame bookkeeping (runs once a frame, from layout() in tree mode or
  // render() without one): settings, OS handoffs, timers, alarm checks.
  _frame: function(env) {
    var s = env.state;
    hour24Pref = clockUses24h(env);
    var notification = env.alarms && env.alarms.consumeNotification && env.alarms.consumeNotification();
    if (notification) {
      s.alarmAdding = false; s.addingZone = false;
      s.tab = notification.kind === 'timer' ? 2 : 1;
      if (notification.kind === 'alarm') {
        s.alarmRinging = {id:notification.id, hour:notification.hour, minute:notification.minute, label:notification.label, repeat:notification.repeat};
        s.alarmRingBuzzAt = 0;
      }
    }

    // Baseline wake so alarms can fire from any tab. A running timer wants a
    // 1s tick; otherwise wake on the next minute boundary. Tab handlers may
    // re-arm a finer interval — last call wins, all consistent with this.
    var now = env.system.time;
    var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
    env.timer(s.timerRunning || s.swRunning ? 1000 : Math.max(1000, msToNextMin));

    // An OS alarm that launched/foregrounded us hands off via env.consumeAlarmFire()
    // ("HH:MM"). Ring it and re-arm that alarm for tomorrow (setAlarmClock is one-shot).
    var fired = env.consumeAlarmFire && env.consumeAlarmFire();
    if (fired === 'timer') {
      // The countdown's OS alarm woke us. Finish the timer if our own tick
      // has not already; a stale fire after a reset just gets dropped.
      if (s.timerRunning) timerFinish(env, s);
      fired = null;
    }
    tickTimer(env, s);
    if (fired) {
      var parts = fired.split(':');
      var fh = parseInt(parts[0], 10), fm = parseInt(parts[1], 10);
      for (var ai = 0; ai < s.alarms.length; ai++) {
        var fa = s.alarms[ai];
        if (fa.enabled && fa.hour === fh && fa.minute === fm) {
          s.alarmRinging = { hour: fh, minute: fm, id: fa.id, repeat: fa.repeat, label: fa.label };
          s.alarmRingBuzzAt = 0;
          // setAlarmClock is one-shot: re-arm repeats for their next occurrence;
          // a 'once' alarm has done its job, so switch it off.
          if (fa.repeat === 'once') fa.enabled = false;
          else android.scheduleAlarm(env, fa.id, fa.hour, fa.minute, alarmDays(fa));
          break;
        }
      }
      if (!s.alarmRinging) { s.alarmRinging = { hour: fh, minute: fm }; s.alarmRingBuzzAt = 0; }
    }

    // Alarm check + ring overlay take precedence over everything else
    checkAlarms(env);
  },

  // Retained tree (uiTreeMode): the tab bar header and the current tab as
  // cards and paged lists. The ring overlay stays immediate (layout() is null
  // while it shows). Without a layer engine render() paints the same tree.
  layout(env) {
    if (!uiTreeMode(env)) return null;
    this._frame(env);
    return env.state.alarmRinging ? null : clockTree(env);
  },

  render(ctx, env) {
    var s = env.state;
    var tree = uiTreeMode(env);
    if (!tree) this._frame(env);
    if (s.alarmRinging) { renderAlarmRing(ctx, env); return; }
    ctx.clear(THEME.bg);
    if (!tree) { uiPaintTree(ctx, env, clockTree(env)); return; }
    // The alarm label field asserts the soft keyboard every frame (inputField
    // does it while drawing; a kept card is not drawn every frame, and the
    // frame resets the request before render, after layout).
    if (s.tab === 1 && s.alarmAdding && s.alarmEditField === 'label' && env.showKeyboard) env.showKeyboard('text');
  },

  destroy(env) {
    if (env.haptics) env.haptics.stop();
    nativeAlarmGeneration++; nativeAlarmBusy = false;
    env.cancelTimers();
  }
};
