var android = require('./_android.js');
var jobs = require('./_jobs.js');

// OS alarm id for the countdown timer (alarms use their own small ids).
var TIMER_ALARM_ID = 9001;

var TABS = ['Clock', 'Alarm', 'Timer'];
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

function standardHeaderMetrics(env) {
  var rowY = PAD - 4;
  var rowH = FONT.back + 14;
  var iconSz = uiIconSize(env, FONT.back, { min: FONT.back, max: Math.round(FONT.back * 1.8) });
  var backW = Math.max(120, PAD * 2 + iconSz * 4);
  var ruleY = rowY + rowH + GAP;
  return {
    rowY: rowY,
    rowH: rowH,
    iconSz: Math.min(iconSz, rowH),
    backW: backW,
    ruleY: ruleY,
    contentY: ruleY + RULE + GAP
  };
}

function clockBottomInset(env) {
  return uiSize(104, env, { min: 88, max: 136 });
}

function clockControlStroke(env) {
  return uiControlStroke(env);
}

function drawClockButton(ctx, env, label, x, y, w, h, id, opts) {
  return drawButton(ctx, env, label, x, y, w, h, id, opts);
}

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

function drawTabBar(ctx, env, tab, running) {
  var W = env.w;
  var chrome = standardHeaderMetrics(env);

  // Standard navbar frame: back chevron inline at the left, tabs filling the rest.
  ctx.setColor('#000000');
  var cols = layoutX(0, W).split([chrome.backW, -1]);
  var backSz = chrome.iconSz;
  drawIcon(ctx, 'back', PAD, chrome.rowY + Math.floor((chrome.rowH - backSz) / 2), backSz, backSz);
  env.hitZone(cols[0].x, 0, cols[0].w, chrome.contentY, 'back_btn');

  // Tabs distributed across the space right of the chevron; active underlined.
  var tabCols = layoutX(cols[1].x, cols[1].w).cols(TABS.length);
  for (var i = 0; i < TABS.length; i++) {
    var col = tabCols[i];
    var label = TABS[i];
    var isRun = (i === 2 && running);
    fitFont(ctx, label, FONT.title, FONT.body, col.w - GAP * 2);
    var tm = ctx.measureText(label);
    var lx = col.x + Math.floor((col.w - tm.width) / 2);
    var ly = chrome.rowY + Math.floor((chrome.rowH - tm.height) / 2);
    ctx.fillText(label, lx, ly);
    if (isRun) ctx.fillCircle(lx + tm.width + GAP, ly + Math.floor(tm.height / 2), 5);
    if (i === tab) ctx.fillRect(lx, chrome.ruleY - RULE * 2, tm.width, RULE);
    env.hitZone(col.x, 0, col.w, chrome.contentY, 'tab_' + i);
  }

  ctx.fillRect(0, chrome.ruleY, W, RULE);
  return chrome.contentY;
}

// A section header row drawn at y: bold title at the left, compact add icon at
// the right, rule under it. Returns height consumed.
function drawSectionHeader(ctx, env, title, hitId, y) {
  var W = env.w;
  // The add button is the only tap target in this row, so the row is at least
  // one physical touch target tall/wide (uiTouchSize honours the screen's
  // 7mm minimum; the font-derived 64px base clamps out at 76px, which is well
  // under that on a dense phone). The 600x800 e-ink case is unchanged: there
  // uiTouchSize(48) is 48, so the old 60px floor still wins.
  var touch = uiTouchSize(env, 48);
  var hdrH = Math.max(uiTouchSize(env, 64, { min: 60, max: 76 }), touch);
  var addSlotW = Math.max(uiTouchSize(env, 64, { min: 60, max: 76 }), touch);
  var addSize = Math.min(uiIconSize(env, 42, { min: 36, max: 64 }), hdrH - GAP * 2);
  var cols = layoutX(PAD, W - PAD * 2).split([-1, addSlotW], GAP);
  ctx.setColor('#000000');
  fitFont(ctx, title, FONT.title, FONT.section, cols[0].w);
  var tm = ctx.measureText(title);
  ctx.fillText(title, PAD, y + Math.floor((hdrH - tm.height) / 2));

  var bx = cols[1].x + cols[1].w - addSize;
  var by = y + Math.floor((hdrH - addSize) / 2);
  drawIconButton(ctx, env, 'plus', bx, by, addSize, addSize, null, {});
  env.hitZone(cols[1].x, y, cols[1].w, hdrH, hitId);

  ctx.fillRect(PAD, y + hdrH, W - PAD * 2, RULE);
  return hdrH + RULE + GAP * 2;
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

// Dedicated full-screen city picker: its own compact title, and each city shows
// the time there NOW (more useful than a raw UTC offset). The tab-bar chevron
// cancels it (handled in render()).
function renderZonePicker(ctx, env, y) {
  var W = env.w, H = env.h, s = env.state;
  var now = env.system.time;

  ctx.setColor('#000000');
  ctx.setFont(FONT.section);
  centerText(ctx, 'Add a city', y, W);
  y += FONT.section + GAP;
  ctx.fillRect(PAD, y, W - PAD * 2, RULE);
  y += RULE + GAP;

  var available = availableZones(s);
  if (available.length === 0) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'All cities added', y + GAP * 3, W);
    return;
  }

  var pickerRowH = Math.max(uiTouchSize(env, 64, { min: 64, max: 88 }),
                            fontHeight(ctx, FONT.body, 'Pago Pago') + GAP * 3);
  pageList(ctx, env, {
    items: available, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: pickerRowH, stateKey: 'zoneScroll',
    renderItem: function(idx, ix, iy, iw) {
      var z = available[idx];
      var t = cityTime(now, z.offset);
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      var cityM = ctx.measureText(z.city);
      var textY = iy + Math.floor((pickerRowH - cityM.height) / 2);
      ctx.fillText(z.city, ix, textY);
      rightText(ctx, fmtHM(t.h, t.m, s.hour24), textY, W);
      env.hitZone(ix, iy, W - PAD * 2, pickerRowH, 'addzone_' + idx);
      ctx.fillRect(ix, iy + pickerRowH - RULE, W - PAD * 2, RULE);
    }
  });

}

// ── Clock tab ──
function renderClock(ctx, env, y) {
  var W = env.w, H = env.h, s = env.state;

  if (s.addingZone) { renderZonePicker(ctx, env, y); return; }

  var now = env.system.time;
  var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
  env.timer(Math.max(1000, msToNextMin));

  var hours = now.getHours();
  var minutes = now.getMinutes();
  var display = fmtHM(hours, minutes, s.hour24);

  // Current time — the hero
  y += uiSize(32, env, { min: 24, max: 48 });
  fitFont(ctx, display, FONT.jumbo, FONT.heading, W - PAD * 2);
  var tm = ctx.measureText(display);
  ctx.fillText(display, Math.floor((W - tm.width) / 2), y);
  y += tm.height + GAP * 2;

  // Date, with a quiet tappable 12/24h toggle grouped on the same baseline.
  var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var dateStr = days[now.getDay()] + ', ' + months[now.getMonth()] + ' ' + now.getDate();
  var fmtLabel = s.hour24 ? '24h' : '12h';
  var dateGap = GAP * 3;
  ctx.setFont(FONT.small);
  var flm = ctx.measureText(fmtLabel);
  var dateFont = fitFont(ctx, dateStr, FONT.body, FONT.small, W - PAD * 2 - flm.width - dateGap);
  var dm = ctx.measureText(dateStr);
  ctx.setFont(FONT.small);
  flm = ctx.measureText(fmtLabel);
  var metaW = dm.width + dateGap + flm.width;
  var metaX = Math.floor((W - metaW) / 2);
  var metaH = Math.max(dm.height, flm.height);
  ctx.setFont(dateFont);
  ctx.fillText(dateStr, metaX, y + Math.floor((metaH - dm.height) / 2));
  ctx.setFont(FONT.small);
  ctx.fillText(fmtLabel, metaX + dm.width + dateGap, y + Math.floor((metaH - flm.height) / 2));
  env.hitZone(metaX + dm.width + dateGap - GAP, y - GAP, flm.width + GAP * 2, metaH + GAP * 2, 'fmt_toggle');
  y += metaH + GAP * 3;

  // "Cities" section header (its own rule is the only separator — no second rule
  // boxing the label in) with the add-key at the right.
  y += drawSectionHeader(ctx, env, 'Cities', 'add_zone', y);


  if (s.zones.length === 0) {
    ctx.setFont(FONT.small);
    centerText(ctx, 'Tap + to add a city', y + GAP * 2, W);
    return;
  }

  // Zone list
  var zoneRowH = Math.max(uiTouchSize(env, 68, { min: 64, max: 92 }),
                          fontHeight(ctx, FONT.body, 'Denver') + GAP * 3);
  pageList(ctx, env, {
    items: s.zones, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: zoneRowH, stateKey: 'zoneListScroll',
    renderItem: function(idx, ix, iy, iw) {
      var z = s.zones[idx];
      var t = cityTime(now, z.offset);
      var zoneHours = t.h, zoneMins = t.m, dayDelta = t.dayDelta;

      ctx.setFont(FONT.body);
      var cityM = ctx.measureText(z.city);
      var textY = iy + Math.floor((zoneRowH - cityM.height) / 2);
      ctx.fillText(z.city, ix, textY);

      // Delete gets a visible icon-button and a full touch slot.
      var chrome = standardHeaderMetrics(env);
      var delSlotW = Math.max(chrome.rowH, uiTouchSize(env, 52, { min: 48, max: 68 }));
      var delBtn = Math.min(delSlotW, zoneRowH - GAP * 2);
      var delSlotX = W - PAD - delSlotW;
      var delX = delSlotX + Math.floor((delSlotW - delBtn) / 2);
      var delY = iy + Math.floor((zoneRowH - delBtn) / 2);
      drawIconButton(ctx, env, 'delete', delX, delY, delBtn, delBtn, null, { ghost: true });
      env.hitZone(delSlotX, iy, delSlotW, zoneRowH, 'delzone_' + idx);

      // Day difference (what actually matters for a call) instead of raw offset
      var rightEdge = delSlotX - GAP * 2;
      var dayStr = dayDelta > 0 ? 'Tomorrow' : (dayDelta < 0 ? 'Yesterday' : '');
      var dayW = 0;
      if (dayStr) {
        ctx.setFont(FONT.small);
        dayW = ctx.measureText(dayStr).width;
        var dayM = ctx.measureText(dayStr);
        ctx.fillText(dayStr, rightEdge - dayW, iy + Math.floor((zoneRowH - dayM.height) / 2));
      }

      var zoneTime = fmtHM(zoneHours, zoneMins, s.hour24);
      ctx.setFont(FONT.body);
      var ztm = ctx.measureText(zoneTime);
      var ztRight = dayStr ? rightEdge - dayW - GAP * 2 : rightEdge;
      ctx.fillText(zoneTime, ztRight - ztm.width, iy + Math.floor((zoneRowH - ztm.height) / 2));

      ctx.fillRect(ix, iy + zoneRowH - RULE, W - PAD * 2, RULE);
    }
  });

}

// ── Alarm tab ──
function renderAlarm(ctx, env, y) {
  var W = env.w, H = env.h, s = env.state;

  if (s.alarmAdding) {
    // Edit alarm sub-screen
    y += GAP;
    ctx.setFont(FONT.section);
    centerText(ctx, 'New alarm', y, W);
    var lm = ctx.measureText('New alarm');
    y += lm.height + GAP * 2;

    var digitH = uiTouchSize(env, 120, { min: 104, max: 148 });
    var colonW = uiSize(46, env, { min: 40, max: 64 });
    var digitW = Math.floor((W - PAD * 2 - colonW) / 2);
    var totalW = digitW * 2 + colonW;
    var startX = Math.floor((W - totalW) / 2);
    var digitFont = fitFont(ctx, '00', FONT.jumbo, FONT.heading, digitW - GAP * 3);

    // Hour box
    ctx.setFont(digitFont);
    var hourFoc = s.alarmEditField === 'hour';
    if (hourFoc) {
      ctx.fillRect(startX, y, digitW, digitH);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.setLineWidth(clockControlStroke(env));
      ctx.strokeRect(startX, y, digitW, digitH);
      ctx.setLineWidth(1);
    }
    var hm = ctx.measureText(s.alarmEditH);
    ctx.fillText(s.alarmEditH, startX + Math.floor((digitW - hm.width) / 2), y + Math.floor((digitH - hm.height) / 2));
    if (hourFoc) ctx.setColor('#000000');
    env.hitZone(startX, y, digitW, digitH, 'afield_hour');

    // Colon
    ctx.setFont(digitFont);
    var cm = ctx.measureText(':');
    ctx.fillText(':', startX + digitW + Math.floor((colonW - cm.width) / 2), y + Math.floor((digitH - cm.height) / 2));

    // Minute box
    var minFoc = s.alarmEditField === 'min';
    if (minFoc) {
      ctx.fillRect(startX + digitW + colonW, y, digitW, digitH);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.setLineWidth(clockControlStroke(env));
      ctx.strokeRect(startX + digitW + colonW, y, digitW, digitH);
      ctx.setLineWidth(1);
    }
    var mm = ctx.measureText(s.alarmEditM);
    ctx.fillText(s.alarmEditM, startX + digitW + colonW + Math.floor((digitW - mm.width) / 2), y + Math.floor((digitH - mm.height) / 2));
    if (minFoc) ctx.setColor('#000000');
    env.hitZone(startX + digitW + colonW, y, digitW, digitH, 'afield_min');

    y += digitH + GAP;
    // In 12h mode, show the resulting time so AM/PM is unambiguous.
    if (!s.hour24) {
      ctx.setFont(FONT.small);
      centerText(ctx, fmtHM(parseInt(s.alarmEditH, 10), parseInt(s.alarmEditM, 10), false), y, W);
      y += FONT.small + GAP;
    }
    y += GAP;

    var stepH = uiTouchSize(env, 44, {min:44,max:64});
    var stepW = (digitW - GAP) / 2;
    ctx.setFont(FONT.body);
    drawClockButton(ctx, env, '-', startX, y, stepW, stepH, 'ahour_down');
    drawClockButton(ctx, env, '+', startX+stepW+GAP, y, stepW, stepH, 'ahour_up');
    var minX = startX+digitW+colonW;
    drawClockButton(ctx, env, '-', minX, y, stepW, stepH, 'amin_down');
    drawClockButton(ctx, env, '+', minX+stepW+GAP, y, stepW, stepH, 'amin_up');
    y += stepH + GAP;

    // Label field (reset font — the digit boxes left it at jumbo)
    var lblH = uiTouchSize(env, 64, { min: 60, max: 86 });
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
    y += lblH + GAP * 2;

    // Repeat chips
    ctx.setFont(FONT.small);
    ctx.fillText('Repeat', PAD, y);
    y += FONT.small + GAP;
    var chipH = uiTouchSize(env, 64, { min: 60, max: 86 });
    var chipW = Math.floor((W - PAD * 2 - GAP * (REPEAT_OPTS.length - 1)) / REPEAT_OPTS.length);
    ctx.setFont(FONT.body);
    for (var c = 0; c < REPEAT_OPTS.length; c++) {
      var cx = PAD + c * (chipW + GAP);
      var sel = (s.alarmRepeat || 'daily') === REPEAT_OPTS[c].key;
      drawClockButton(ctx, env, REPEAT_OPTS[c].label, cx, y, chipW, chipH, 'arep_' + REPEAT_OPTS[c].key, { filled: sel });
    }

    var btnW = Math.floor((W - PAD * 3) / 2);
    var btnH = uiTouchSize(env, 76, { min: 68, max: 98 });
    var btnY = H - btnH - clockBottomInset(env);
    ctx.setFont(FONT.section);
    drawClockButton(ctx, env, 'Cancel', PAD, btnY, btnW, btnH, 'alarm_cancel', { ghost: true });
    drawClockButton(ctx, env, 'Save', PAD * 2 + btnW, btnY, btnW, btnH, 'alarm_save', { filled: true });
    return;
  }

  // List mode
  // Header: next-ring headline on the left, + on the right.
  var nextMs = null;
  for (var ni = 0; ni < s.alarms.length; ni++) {
    var na = s.alarms[ni];
    if (!na.enabled) continue;
    var nf = nextFire(na.hour, na.minute, alarmDays(na));
    if (nextMs === null || nf < nextMs) nextMs = nf;
  }
  var headline = nextMs !== null ? 'Next ' + fmtUntil(nextMs)
    : (s.alarms.length ? 'All alarms off' : 'Alarms');
  y += GAP;
  y += drawSectionHeader(ctx, env, headline, 'add_alarm', y);

  if (s.alarms.length === 0) {
    var cy0 = y + Math.floor((H - y) / 2) - FONT.body;
    ctx.setFont(FONT.body);
    centerText(ctx, 'No alarms yet', cy0, W);
    ctx.setFont(FONT.small);
    centerText(ctx, 'Tap + to add one', cy0 + FONT.body + GAP, W);
    return;
  }

  var rowH = Math.max(uiTouchSize(env, 92, { min: 84, max: 120 }),
                      fontHeight(ctx, FONT.heading, '8:00 PM') + fontHeight(ctx, FONT.small, 'Every day') + GAP * 4);
  pageList(ctx, env, {
    items: s.alarms, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'alarmScroll',
    renderItem: function(j, ix, iy, iw) {
      var alarm = s.alarms[j];
      ctx.setColor('#000000');

      // Time, then a quiet subline: label · repeat. The subline sits well above
      // the row rule so its descenders (e.g. "Every day") don't cross it.
      var sub = [];
      if (alarm.label) sub.push(alarm.label);
      sub.push(repeatLabel(alarm.repeat));
      var subStr = sub.join('  ' + String.fromCharCode(183) + '  ');
      var hasSub = subStr.length > 0;
      ctx.setFont(FONT.heading);
      var ts = fmtHM(alarm.hour, alarm.minute, s.hour24);
      var timeM = ctx.measureText(ts);
      var tTop = hasSub ? iy + GAP * 2 : iy + Math.floor((rowH - timeM.height) / 2);
      ctx.fillText(ts, ix, tTop);
      if (hasSub) {
        ctx.setFont(FONT.small);
        var subM = ctx.measureText(subStr);
        ctx.fillText(truncateText(ctx, subStr, W - PAD * 2 - 170), ix, iy + rowH - subM.height - GAP * 2);
      }

      // Trash at far right — same delete language as the world-clock rows
      var delSlotW = uiTouchSize(env, 58, { min: 52, max: 72 });
      var delSz = Math.min(uiIconSize(env, 42, { min: 36, max: 54 }), rowH - GAP * 2);
      var delSlotX = W - PAD - delSlotW;
      var delX = delSlotX + Math.floor((delSlotW - delSz) / 2);
      drawIcon(ctx, 'delete', delX, iy + Math.floor((rowH - delSz) / 2), delSz, delSz);
      env.hitZone(delSlotX, iy, delSlotW, rowH, 'adel_' + j);

      // Real pill toggle: solid track + knob right = on; outline + knob left = off.
      // Spaced well clear of the delete so the two don't mis-tap.
      var twW = uiTouchSize(env, 64, { min: 58, max: 82 });
      var twH = uiTouchSize(env, 36, { min: 32, max: 48 });
      var knobR = Math.floor(twH * 0.36);
      var twX = delSlotX - GAP * 3 - twW;
      var twY = iy + Math.floor((rowH - twH) / 2);
      var cy = twY + Math.floor(twH / 2);
      if (alarm.enabled) {
        ctx.fillRoundRect(twX, twY, twW, twH, Math.floor(twH / 2));
        ctx.setColor('#FFFFFF');
        ctx.fillCircle(twX + twW - Math.floor(twH / 2), cy, knobR);
        ctx.setColor('#000000');
      } else {
        ctx.fillRoundRect(twX, twY, twW, twH, Math.floor(twH / 2));
        ctx.setColor('#FFFFFF');
        ctx.fillRoundRect(twX + 2, twY + 2, twW - 4, twH - 4, Math.floor((twH - 4) / 2));
        ctx.setColor('#000000');
        ctx.fillCircle(twX + Math.floor(twH / 2), cy, knobR);
      }
      env.hitZone(twX - GAP, iy, twW + GAP * 2, rowH, 'atoggle_' + j);

      ctx.fillRect(ix, iy + rowH - RULE, W - PAD * 2, RULE);
    }
  });
}

// ── Timer (countdown + focus presets; Pomodoro folded in) ──
function renderTimer(ctx, env, y) {
  var W = env.w, H = env.h, s = env.state;

  var btnH = uiTouchSize(env, 78, { min: 70, max: 100 });
  var btnY = H - btnH - clockBottomInset(env);

  if (s.timerRunning || s.timerRemaining > 0) {
    // Running/paused display
    var displaySecs = s.timerRemaining;
    var timeStr;
    if (displaySecs >= 3600) {
      timeStr = pad2(Math.floor(displaySecs / 3600)) + ':' + pad2(Math.floor((displaySecs % 3600) / 60)) + ':' + pad2(displaySecs % 60);
    } else {
      timeStr = pad2(Math.floor(displaySecs / 60)) + ':' + pad2(displaySecs % 60);
    }

    var timeAreaH = btnY - GAP - 8 - y;
    fitFont(ctx, timeStr, FONT.jumbo, FONT.heading, W - PAD * 2);
    var runM = ctx.measureText(timeStr);
    ctx.fillText(timeStr, Math.floor((W - runM.width) / 2), y + Math.floor((timeAreaH - runM.height) / 2));

    // Progress bar — bold enough to read on e-ink
    var barH = 12;
    var barY = btnY - GAP - barH;
    var progress = s.timerTotal > 0 ? 1 - s.timerRemaining / s.timerTotal : 0;
    var barW = W - PAD * 2;
    ctx.fillRoundRect(PAD, barY, barW, barH, Math.floor(barH / 2));
    ctx.setColor('#FFFFFF');
    ctx.fillRoundRect(PAD + 2, barY + 2, barW - 4, barH - 4, Math.floor((barH - 4) / 2));
    ctx.setColor('#000000');
    if (progress > 0) ctx.fillRoundRect(PAD, barY, Math.max(Math.floor(barW * progress), barH), barH, Math.floor(barH / 2));
  } else {
    // Edit mode — one microwave display. Type digits; they load from the right.
    var hasDigits = (s.timerDigits || '').length > 0;
    var disp = timerDigitsToDisplay(s.timerDigits);

    // Vertically center the whole cluster (display + hint + presets [+ pips]) in
    // the area between the tab bar and the buttons — no more top-heavy void.
    var hasPips = s.sessionsDone > 0;
    fitFont(ctx, disp, FONT.jumbo, FONT.heading, W - PAD * 2 - uiTouchSize(env, 64, { min: 56, max: 82 }));
    var dispM0 = ctx.measureText(disp);
    var presetH = uiTouchSize(env, 64, { min: 60, max: 84 });
    var blockH = dispM0.height + GAP * 2 + FONT.small + GAP * 4 + presetH
      + (hasPips ? (GAP * 3 + 10 + GAP + FONT.small) : 0);
    var availH = (btnY - GAP) - y;
    var keyH = Math.min(uiTouchSize(env, 60, {min:48,max:80}), Math.max(36, (availH - blockH - GAP*6) / 4));
    blockH += keyH*4 + GAP*5;
    var dy = y + Math.max(GAP, Math.floor((availH - blockH) * 0.45));

    fitFont(ctx, disp, FONT.jumbo, FONT.heading, W - PAD * 2 - uiTouchSize(env, 64, { min: 56, max: 82 }));
    if (!hasDigits) ctx.setAlpha(0.35);   // dim the 00:00 placeholder
    var dm = ctx.measureText(disp);
    var dispX = Math.floor((W - dm.width) / 2);
    ctx.fillText(disp, dispX, dy);
    ctx.setAlpha(1.0);

    // Backspace key to the right of the number (touch parity with the keyboard)
    if (hasDigits) {
      var bsSz = uiIconSize(env, 48, { min: 42, max: 62 });
      var bsX = dispX + dm.width + GAP * 2;
      var bsY = dy + Math.floor((dm.height - bsSz) / 2);
      if (bsX + bsSz <= W - PAD) {
        drawIcon(ctx, 'delete', bsX, bsY, bsSz, bsSz);
        env.hitZone(bsX - GAP * 2, dy - GAP, bsSz + GAP * 4, dm.height + GAP * 2, 'timer_bs');
      }
    }

    // Hint
    ctx.setFont(FONT.small);
    centerText(ctx, hasDigits ? 'h  m  s' : 'type minutes, then seconds', dy + dm.height + GAP, W);

    // Presets
    var presetY = dy + dm.height + GAP + FONT.small + GAP * 3;
    var presetW = Math.floor((W - PAD * 2 - GAP * (TIMER_PRESETS.length - 1)) / TIMER_PRESETS.length);
    ctx.setFont(FONT.body);
    for (var pr = 0; pr < TIMER_PRESETS.length; pr++) {
      var px = PAD + pr * (presetW + GAP);
      drawClockButton(ctx, env, TIMER_PRESETS[pr].label, px, presetY, presetW, presetH, 'tpreset_' + pr, {});
    }

    var keyY = presetY + presetH + GAP * 2;
    var keyW = (W - PAD*2 - GAP*2) / 3;
    var keys = ['1','2','3','4','5','6','7','8','9','Clear','0','Del'];
    for (var ki=0;ki<keys.length;ki++) {
      drawClockButton(ctx, env, keys[ki], PAD+(ki%3)*(keyW+GAP), keyY+Math.floor(ki/3)*(keyH+GAP), keyW, keyH, 'timer_key_'+keys[ki]);
    }

    // Focus tally — completed timers today, as filled pips (Pomodoro, folded in)
    if (s.sessionsDone > 0) {
      var pipsY = keyY + 4*(keyH+GAP) + GAP;
      var n = Math.min(s.sessionsDone, 12);
      var pipGap = 18, pipR = 5;
      var rowW = (n - 1) * pipGap;
      var px0 = Math.floor((W - rowW) / 2);
      for (var k = 0; k < n; k++) ctx.fillCircle(px0 + k * pipGap, pipsY, pipR);
      ctx.setFont(FONT.small);
      centerText(ctx, s.sessionsDone + ' done today', pipsY + pipR + GAP, W);
    }
  }

  // Buttons. Start is filled only when there's a time to start; otherwise it
  // recedes to an outline so the screen doesn't promise an action that no-ops.
  var btnW = Math.floor((W - PAD * 3) / 2);
  ctx.setFont(FONT.section);
  var startLabel = s.timerRunning ? 'Pause' : 'Start';
  var canStart = s.timerRunning || s.timerRemaining > 0 || timerDigitsToSecs(s.timerDigits) > 0;
  drawClockButton(ctx, env, startLabel, PAD, btnY, btnW, btnH, 'timer_start', canStart ? { filled: true } : {});
  drawClockButton(ctx, env, 'Reset', PAD * 2 + btnW, btnY, btnW, btnH, 'timer_reset', { ghost: true });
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

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');

  var a = s.alarmRinging;
  ctx.setFont(FONT.section);
  centerText(ctx, a.timer ? 'Timer' : 'Alarm', Math.floor(H * 0.22), W);

  var timeStr = a.timer ? formatSec(a.total || 0) : fmtHM(a.hour, a.minute, s.hour24);
  ctx.setFont(FONT.jumbo);
  var tm = ctx.measureText(timeStr);
  ctx.fillText(timeStr, Math.floor((W - tm.width) / 2), Math.floor(H * 0.30));

  // Label (if any) tells you which alarm this is
  if (a.label) {
    ctx.setFont(FONT.body);
    centerText(ctx, a.label, Math.floor(H * 0.30) + FONT.jumbo + GAP, W);
  }

  var btnH = 60;
  var btnW = Math.floor((W - PAD * 3) / 2);
  var by = Math.floor(H * 0.64);
  ctx.setFont(FONT.section);
  if (a.timer) {
    // A finished countdown has nothing to snooze: one wide Dismiss.
    drawClockButton(ctx, env, 'Dismiss', PAD, by, W - PAD * 2, btnH, 'alarm_dismiss', { filled: true });
  } else {
    drawClockButton(ctx, env, 'Snooze 5 min', PAD, by, btnW, btnH, 'alarm_snooze', { ghost: true });
    drawClockButton(ctx, env, 'Dismiss', PAD * 2 + btnW, by, btnW, btnH, 'alarm_dismiss', { filled: true });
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
      hour24: true,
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
      sessionsDone: 0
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
      if (hit === 'tab_' + t) { s.tab = t; return true; }
    }

    if (s.addingZone) return this._zonePickerInput(env);
    if (s.tab === 0) return this._clockInput(env);
    if (s.tab === 1) return this._alarmInput(env);
    return this._timerInput(env);
  },

  _zonePickerInput: function(env) {
    var s = env.state;
    var hit = env.input.hit;
    if (!hit || hit.indexOf('addzone_') !== 0) return false;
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
    if (hit === 'fmt_toggle') { s.hour24 = !s.hour24; return true; }
    if (hit === 'add_zone') { s.addingZone = true; s.zoneScroll = 0; return true; }
    if (hit && hit.indexOf('delzone_') === 0) {
      var d = parseInt(hit.slice(8), 10);
      if (s.zones[d]) { s.zones.splice(d, 1); return true; }
    }
    return false;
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
    return false;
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

  render(ctx, env) {
    var s = env.state;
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
    env.timer(s.timerRunning ? 1000 : Math.max(1000, msToNextMin));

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
    if (s.alarmRinging) { renderAlarmRing(ctx, env); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawTabBar(ctx, env, s.tab, s.timerRunning);
    if (env.alarms && (s.tab !== 0 || s.nativeAlarmError)) {
      ctx.setFont(FONT.small);
      var imported = s.alarms.some(function(a) { return a.imported; });
      var notice = s.nativeAlarmError || (nativeAlarmBusy ? 'Saving/loading alarms...' : imported ? 'Imported alarms are off; enable to schedule' : 'Alerts follow iOS notification settings');
      centerText(ctx, truncateText(ctx, notice, env.w - PAD*2), y+GAP, env.w);
      y += FONT.small + GAP*2;
    }

    if (s.tab === 0) renderClock(ctx, env, y);
    else if (s.tab === 1) renderAlarm(ctx, env, y);
    else renderTimer(ctx, env, y);
  },

  destroy(env) {
    if (env.haptics) env.haptics.stop();
    nativeAlarmGeneration++; nativeAlarmBusy = false;
    env.cancelTimers();
  }
};
