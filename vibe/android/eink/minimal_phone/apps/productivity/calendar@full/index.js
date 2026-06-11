// Calendar — month grid backed by the Android CalendarProvider.
//
// Events (incl. Google Calendar, via the device's Google sync adapter) are
// read through data/providers/calendar. Module-level caches survive
// re-renders but are wiped on destroy / hot reload / process restart, so the
// next render re-syncs. Mirrors the contacts@full sync pattern.
//
// NOTE: reading/writing needs READ_CALENDAR + WRITE_CALENDAR, which were
// added to AndroidManifest.xml alongside the provider. On an APK built before
// that, the OS auto-denies and the widget shows a "grant access" state — a
// desktop `make install` is required to pick up the new permission.

var android = require('./_android.js');
var calProvider = require('./calendar');

var _events = {};          // dateKey "YYYY-MM-DD" -> [ev]
var _cals = [];            // calendars from the provider
var _writeCal = null;      // first writable calendar {id, tz} (month-view gate)
var _syncing = false;
var _syncError = null;
var _permState = 'unknown'; // 'unknown' | 'granted' | 'asked'
var _rangeStart = null;     // currently-loaded window [start, end)
var _rangeEnd = null;
var _deviceTz = null;       // device IANA zone, fetched once for writes

function scheduleRerender(env) {
  if (env && env.timer) env.timer(50);
}

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

function writableCals() {
  return _cals.filter(function(c) { return c.writable; });
}

// Date keys a single event covers. All-day events store dtstart at UTC
// midnight (read in UTC); timed events are absolute (read in local). A
// multi-day event lands under every day in [start, end), so it shows on each
// spanned cell. setDate/setUTCDate increments are DST-safe.
function dayKey(d, utc) {
  return utc
    ? d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
    : d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
function eventDayKeys(ev) {
  var utc = !!ev.allDay;
  var endMs = (ev.end != null && ev.end > ev.start) ? ev.end - 1 : ev.start;
  var cur = new Date(ev.start);
  var endK = dayKey(new Date(endMs), utc);
  var keys = [], guard = 0;
  while (guard++ < 400) {
    var k = dayKey(cur, utc);
    keys.push(k);
    if (k === endK) break;
    if (utc) cur.setUTCDate(cur.getUTCDate() + 1);
    else cur.setDate(cur.getDate() + 1);
  }
  return keys;
}

function timeLabel(ev) {
  if (ev.allDay) return '';
  var d = new Date(ev.start);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function durLabel(min) {
  var h = Math.floor(min / 60), m = min % 60;
  if (h && m) return h + 'h ' + m + 'm';
  if (h) return h + 'h';
  return m + 'm';
}

function rangeCovers(start, end) {
  return _rangeStart != null && _rangeEnd != null &&
         start >= _rangeStart && end <= _rangeEnd;
}

function loadRange(env, start, end) {
  if (_syncing) return;
  _syncing = true;
  _syncError = null;
  var calsP = _cals.length ? Promise.resolve(_cals)
                           : calProvider.listCalendars(env);
  calsP.then(function(cals) {
    _cals = cals;
    if (!_writeCal) {
      for (var i = 0; i < cals.length; i++) {
        if (cals[i].writable) { _writeCal = { id: cals[i].id, tz: cals[i].tz }; break; }
      }
    }
    if (!_deviceTz) android.deviceTimezone(env, function(tz) { _deviceTz = tz; });
    return calProvider.listEvents(env, { start: start, end: end });
  }).then(function(list) {
    // Drop events from hidden/un-synced calendars.
    var visible = {};
    for (var c = 0; c < _cals.length; c++) if (_cals[c].visible) visible[_cals[c].id] = true;
    var map = {};
    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      if (ev.calId != null && !visible[ev.calId]) continue;
      var keys = eventDayKeys(ev);
      for (var j = 0; j < keys.length; j++) (map[keys[j]] = map[keys[j]] || []).push(ev);
    }
    _events = map;
    _rangeStart = start;
    _rangeEnd = end;
    _syncing = false;
    env.log('calendar: loaded ' + list.length + ' events');
    scheduleRerender(env);
  })['catch'](function(err) {
    _syncError = String(err);
    _syncing = false;
    env.log('calendar: load failed: ' + err);
    scheduleRerender(env);
  });
}

// Permission gate + load. Re-checks permission every render until granted
// (Android's grant result isn't observed, so we poll via re-render).
function ensureSync(env, start, end) {
  if (_permState === 'granted') {
    if (!_syncing && !rangeCovers(start, end)) loadRange(env, start, end);
    return;
  }
  var act = env.jni.getActivity();
  android.hasCalendarPermission(env, act, function(granted) {
    if (granted) {
      _permState = 'granted';
      loadRange(env, start, end);
      return;
    }
    if (_permState === 'unknown') {
      _permState = 'asked';
      android.requestCalendarPermission(env, act, function() {
        scheduleRerender(env);
      });
    }
  });
}

function reloadCurrent(env) {
  _rangeStart = null; _rangeEnd = null;  // force reload on next ensureSync
  scheduleRerender(env);
}

function deleteEvent(env, ev) {
  calProvider.removeEvent(env, ev.id)
    .then(function() { reloadCurrent(env); })
    ['catch'](function(err) { _syncError = String(err); scheduleRerender(env); });
}

function openCompose(env) {
  var st = env.state;
  st.addingEvent = true;
  st.eventText = '';
  // Restore the last-used calendar if it's still writable.
  var wc = writableCals();
  st.composeCalIdx = 0;
  for (var i = 0; i < wc.length; i++) {
    if (wc[i].id === st.calId) { st.composeCalIdx = i; break; }
  }
}

function closeCompose(env) {
  env.state.addingEvent = false;
  env.state.eventText = '';
}

function saveCompose(env) {
  var st = env.state;
  var wc = writableCals();
  if (!st.eventText || !wc.length) return;
  var cal = wc[clamp(st.composeCalIdx, 0, wc.length - 1)];
  var y = st.viewYear, m = st.viewMonth, d = st.selectedDay;
  var ev = { calId: cal.id, title: st.eventText };
  if (st.composeMode === 'allday') {
    var s = Date.UTC(y, m, d);
    ev.start = s; ev.end = s + 86400000; ev.allDay = true;
  } else {
    var ts = new Date(y, m, d, st.composeHour, st.composeMin, 0, 0).getTime();
    ev.start = ts; ev.end = ts + st.composeDurMin * 60000;
    ev.allDay = false; ev.tz = cal.tz || _deviceTz;
  }
  st.calId = cal.id;  // remember choice
  calProvider.addEvent(env, ev)
    .then(function() { closeCompose(env); reloadCurrent(env); })
    ['catch'](function(err) { _syncError = String(err); scheduleRerender(env); });
}

// label on the left, [-] value [+] on the right. Returns nothing; the caller
// inspects env.input.hit for idMinus / idPlus.
function drawStepper(ctx, env, label, valueText, x, y, w, h, idMinus, idPlus) {
  var btn = h;  // square +/- buttons
  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  ctx.fillText(label, x, y + Math.floor((h - FONT.body) / 2));

  var plusX = x + w - btn;
  var minusX = plusX - btn - 96;  // value sits between the two buttons
  drawButton(ctx, env, '-', minusX, y, btn, h, idMinus);
  drawButton(ctx, env, '+', plusX, y, btn, h, idPlus);

  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  var vm = ctx.measureText(valueText);
  var valCx = (minusX + btn + plusX) / 2;
  ctx.fillText(valueText, valCx - vm.width / 2, y + Math.floor((h - vm.height) / 2));
}

module.exports = {
  name: 'app.calendar',
  params: {},

  init(env) {
    var now = env.system.time;
    initState(env, {
      addingEvent: false,
      eventText: '',
      composeMode: 'timed',   // 'timed' | 'allday'
      composeHour: 9,
      composeMin: 0,
      composeDurMin: 60,
      composeCalIdx: 0,
      calId: null
    });
    // View state always resets to today on open.
    env.state.viewYear = now.getFullYear();
    env.state.viewMonth = now.getMonth();
    env.state.selectedDay = now.getDate();
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    var st = env.state;
    var now = env.system.time;

    if (isEmbedded(env)) {
      var cs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      ensureSync(env, cs, cs + 45 * 86400000);
      this._renderCompact(ctx, env, now);
      this._tickTimers(env);
      return;
    }

    if (st.addingEvent) {
      this._renderCompose(ctx, env);
      this._tickTimers(env);
      return;
    }

    if (handleBack(env)) return;
    this._renderMonth(ctx, env, now);
    this._tickTimers(env);
  },

  _renderMonth: function(ctx, env, now) {
    var W = env.w;
    var st = env.state;
    var todayY = now.getFullYear();
    var todayM = now.getMonth();
    var todayD = now.getDate();

    // Navigation keys
    if (env.input.key === 'ArrowLeft') {
      st.viewMonth--;
      if (st.viewMonth < 0) { st.viewMonth = 11; st.viewYear--; }
      st.selectedDay = 1;
    }
    if (env.input.key === 'ArrowRight') {
      st.viewMonth++;
      if (st.viewMonth > 11) { st.viewMonth = 0; st.viewYear++; }
      st.selectedDay = 1;
    }
    if (env.input.key === 'ArrowUp' && st.selectedDay > 7) {
      st.selectedDay -= 7;
    }
    if (env.input.key === 'ArrowDown') {
      var maxDay = new Date(st.viewYear, st.viewMonth + 1, 0).getDate();
      if (st.selectedDay + 7 <= maxDay) st.selectedDay += 7;
    }

    // Load the visible month's events.
    var monthStart = new Date(st.viewYear, st.viewMonth, 1).getTime();
    var monthEnd = new Date(st.viewYear, st.viewMonth + 1, 1).getTime();
    ensureSync(env, monthStart, monthEnd);

    // Header
    var months = ['January','February','March','April','May','June',
                     'July','August','September','October','November','December'];
    var title = months[st.viewMonth] + ' ' + st.viewYear;
    var y = drawHeader(ctx, env, title);

    // Prev / Next / Today buttons
    var btnW = 70;
    var btnH = 48;
    drawIconButton(ctx, env, 'chevron_left', PAD, y, btnW, btnH, 'prev_month');
    drawIconButton(ctx, env, 'chevron_right', W - PAD - btnW, y, btnW, btnH, 'next_month');
    drawButton(ctx, env, 'Today', W / 2 - 60, y, 120, btnH, 'go_today');

    if (env.input.hit === 'prev_month') {
      st.viewMonth--;
      if (st.viewMonth < 0) { st.viewMonth = 11; st.viewYear--; }
      st.selectedDay = 1;
    }
    if (env.input.hit === 'next_month') {
      st.viewMonth++;
      if (st.viewMonth > 11) { st.viewMonth = 0; st.viewYear++; }
      st.selectedDay = 1;
    }
    if (env.input.hit === 'go_today') {
      st.viewYear = todayY;
      st.viewMonth = todayM;
      st.selectedDay = todayD;
    }

    y += btnH + GAP * 2;

    // Day-of-week headers
    var days = ['Su','Mo','Tu','We','Th','Fr','Sa'];
    var gridLeft = PAD;
    var gridW = W - PAD * 2;
    var cellW = Math.floor(gridW / 7);
    var cellH = 52;

    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    var m;
    for (var i = 0; i < 7; i++) {
      var cx0 = gridLeft + i * cellW + cellW / 2;
      m = ctx.measureText(days[i]);
      ctx.fillText(days[i], cx0 - m.width / 2, y);
    }
    y += m.height + GAP;
    ctx.fillRect(gridLeft, y, gridW, RULE);
    y += RULE + GAP;

    // Calendar grid
    var firstDay = new Date(st.viewYear, st.viewMonth, 1).getDay();
    var daysInMonth = new Date(st.viewYear, st.viewMonth + 1, 0).getDate();
    var isCurrentMonth = st.viewYear === todayY && st.viewMonth === todayM;

    var row = 0;
    for (var d = 1; d <= daysInMonth; d++) {
      var col = (firstDay + d - 1) % 7;
      if (d > 1 && col === 0) row++;

      var cx = gridLeft + col * cellW + cellW / 2;
      var cy = y + row * cellH + cellH / 2;
      var r = 14;

      var isToday = isCurrentMonth && d === todayD;
      var isSelected = d === st.selectedDay;
      var dateKey = st.viewYear + '-' + pad2(st.viewMonth + 1) + '-' + pad2(d);
      var hasEvents = _events[dateKey] && _events[dateKey].length > 0;

      env.hitZone(gridLeft + col * cellW, y + row * cellH, cellW, cellH, 'day_' + d);
      if (env.input.hit === 'day_' + d) st.selectedDay = d;

      if (isToday) {
        ctx.setColor('#000000');
        ctx.fillCircle(cx, cy, r);
        ctx.setColor('#FFFFFF');
      } else if (isSelected) {
        ctx.setColor('#000000');
        ctx.drawCircle(cx, cy, r);
        ctx.setColor('#000000');
      } else {
        ctx.setColor('#000000');
      }

      ctx.setFont(FONT.body);
      var txt = '' + d;
      var tm = ctx.measureText(txt);
      ctx.fillText(txt, cx - tm.width / 2, cy - tm.height / 2);

      if (isToday) ctx.setColor('#000000');

      if (hasEvents) {
        ctx.setColor('#000000');
        ctx.fillCircle(cx, cy + r + 4, 2);
      }
    }

    var totalRows = Math.ceil((firstDay + daysInMonth) / 7);
    y += totalRows * cellH + GAP * 2;

    ctx.setColor('#000000');
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Selected date events
    var selKey = st.viewYear + '-' + pad2(st.viewMonth + 1) + '-' + pad2(st.selectedDay);
    var selEvents = _events[selKey] || [];

    ctx.setFont(FONT.section);
    ctx.setColor('#000000');
    var dayNames = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    var selDate = new Date(st.viewYear, st.viewMonth, st.selectedDay);
    var dateLabel = dayNames[selDate.getDay()] + ', ' + months[st.viewMonth] + ' ' + st.selectedDay;
    var dlm = ctx.measureText(dateLabel);
    ctx.fillText(dateLabel, PAD, y);
    y += dlm.height + GAP;

    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Sync / permission status line
    if (_permState !== 'granted') {
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      ctx.fillText(_permState === 'asked'
        ? 'Calendar access needed — tap Grant'
        : 'Checking calendar access...', PAD, y);
      y += dlm.height + GAP;
      if (_permState === 'asked') {
        drawButton(ctx, env, 'Grant access', PAD, y, W - PAD * 2, 48, 'grant');
        if (env.input.hit === 'grant') { _permState = 'unknown'; scheduleRerender(env); }
      }
      return;
    }

    // Event list
    ctx.setFont(FONT.body);
    var evMetrics = ctx.measureText('Mg');
    var evRowH = Math.max(evMetrics.height + GAP * 2, 44);
    var delBtnSize = 44;

    if (_syncing && selEvents.length === 0) {
      ctx.setFont(FONT.small);
      ctx.fillText('Loading...', PAD, y);
      y += evMetrics.height + GAP;
    } else if (selEvents.length === 0) {
      ctx.setFont(FONT.small);
      ctx.fillText(_syncError ? ('Error: ' + _syncError) : 'No events', PAD, y);
      y += evMetrics.height + GAP;
    } else {
      for (var ei = 0; ei < selEvents.length; ei++) {
        var ev = selEvents[ei];
        var evY = y;
        ctx.setColor('#000000');
        ctx.fillCircle(PAD + 4, evY + Math.floor(evRowH / 2), 3);

        var tl = timeLabel(ev);
        var label = (tl ? tl + '  ' : '') + ev.title;
        ctx.setFont(FONT.body);
        var lineText = truncateText(ctx, label, W - PAD * 2 - 16 - delBtnSize - GAP);
        ctx.fillText(lineText, PAD + 16, evY + Math.floor((evRowH - evMetrics.height) / 2));

        drawIconButton(ctx, env, 'close', W - PAD - delBtnSize, evY + Math.floor((evRowH - delBtnSize) / 2), delBtnSize, delBtnSize, 'del_' + ei, { ghost: true });
        if (env.input.hit === 'del_' + ei) deleteEvent(env, ev);
        y += evRowH;
      }
    }

    y += GAP;

    // Add event — opens the compose view
    var canAdd = !!_writeCal;
    drawButton(ctx, env, canAdd ? '+ Add Event' : 'No writable calendar', PAD, y, W - PAD * 2, 48, 'add_event');
    if (canAdd && env.input.hit === 'add_event') openCompose(env);
  },

  // Full-screen compose: title, all-day/timed toggle, time + duration
  // steppers, and a calendar picker that cycles writable calendars.
  _renderCompose: function(ctx, env) {
    var W = env.w;
    var st = env.state;
    var wc = writableCals();
    var cal = wc.length ? wc[clamp(st.composeCalIdx, 0, wc.length - 1)] : null;

    var y = drawHeader(ctx, env, 'New Event');
    if (env.input.hit === 'back_btn' || env.input.key === 'Escape') {
      closeCompose(env); return;
    }

    var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    ctx.fillText(months[st.viewMonth] + ' ' + st.selectedDay + ', ' + st.viewYear, PAD, y);
    y += FONT.body + GAP * 2;

    // Title field (captures typed text)
    var fieldH = 48;
    drawTextField(ctx, env, st.eventText, PAD, y, W - PAD * 2, fieldH, 'title_input', { focused: true, placeholder: 'Event title' });
    if (env.input.key === 'Backspace') st.eventText = st.eventText.slice(0, -1);
    else if (env.input.text && env.input.text.length === 1) st.eventText += env.input.text;
    y += fieldH + GAP * 2;

    // All-day / Timed toggle
    var halfW = (W - PAD * 2 - GAP) / 2;
    drawButton(ctx, env, 'All day', PAD, y, halfW, fieldH, 'mode_allday', { filled: st.composeMode === 'allday' });
    drawButton(ctx, env, 'Timed', PAD + halfW + GAP, y, halfW, fieldH, 'mode_timed', { filled: st.composeMode === 'timed' });
    if (env.input.hit === 'mode_allday') st.composeMode = 'allday';
    if (env.input.hit === 'mode_timed') st.composeMode = 'timed';
    y += fieldH + GAP * 2;

    // Time + duration steppers (timed only)
    if (st.composeMode === 'timed') {
      var rowH = 48;
      var timeStr = pad2(st.composeHour) + ':' + pad2(st.composeMin);
      drawStepper(ctx, env, 'Start', timeStr, PAD, y, W - PAD * 2, rowH, 'hr_minus', 'hr_plus');
      if (env.input.hit === 'hr_minus') st.composeHour = (st.composeHour + 23) % 24;
      if (env.input.hit === 'hr_plus') st.composeHour = (st.composeHour + 1) % 24;
      y += rowH + GAP;

      drawStepper(ctx, env, 'Minute', pad2(st.composeMin), PAD, y, W - PAD * 2, rowH, 'min_minus', 'min_plus');
      if (env.input.hit === 'min_minus') st.composeMin = (st.composeMin + 45) % 60;
      if (env.input.hit === 'min_plus') st.composeMin = (st.composeMin + 15) % 60;
      y += rowH + GAP;

      drawStepper(ctx, env, 'Duration', durLabel(st.composeDurMin), PAD, y, W - PAD * 2, rowH, 'dur_minus', 'dur_plus');
      if (env.input.hit === 'dur_minus') st.composeDurMin = clamp(st.composeDurMin - 15, 15, 1440);
      if (env.input.hit === 'dur_plus') st.composeDurMin = clamp(st.composeDurMin + 15, 15, 1440);
      y += rowH + GAP * 2;
    }

    // Calendar picker — tap to cycle writable calendars
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    ctx.fillText('CALENDAR', PAD, y);
    y += FONT.small + GAP;
    var calLabel = cal ? (cal.name + (cal.account ? '  (' + cal.account + ')' : '')) : 'No writable calendar';
    ctx.setFont(FONT.body);
    calLabel = truncateText(ctx, calLabel + (wc.length > 1 ? '   ⟳' : ''), W - PAD * 2 - GAP * 2);
    drawButton(ctx, env, calLabel, PAD, y, W - PAD * 2, fieldH, 'cal_cycle');
    if (env.input.hit === 'cal_cycle' && wc.length) {
      st.composeCalIdx = (clamp(st.composeCalIdx, 0, wc.length - 1) + 1) % wc.length;
    }
    y += fieldH + GAP * 2;

    // Cancel / Save
    var canSave = !!st.eventText && !!cal;
    drawButton(ctx, env, 'Cancel', PAD, y, halfW, fieldH, 'compose_cancel');
    drawButton(ctx, env, 'Save', PAD + halfW + GAP, y, halfW, fieldH, 'compose_save', { filled: canSave });
    if (env.input.hit === 'compose_cancel') { closeCompose(env); return; }
    if ((env.input.hit === 'compose_save' || env.input.key === 'Enter') && canSave) saveCompose(env);

    if (_syncError) {
      y += fieldH + GAP;
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      ctx.fillText(truncateText(ctx, 'Error: ' + _syncError, W - PAD * 2), PAD, y);
    }
  },

  // Drive re-renders while async work is pending; idle otherwise (e-ink).
  _tickTimers: function(env) {
    if (_syncing) env.timer(50);
    else if (_permState !== 'granted') env.timer(500);
    else env.cancelTimers();
  },

  // Compact mode: upcoming events list (used when embedded in home screen).
  _renderCompact: function(ctx, env, now) {
    var W = env.w, H = env.h;
    var dayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

    var ly = layoutY(PAD);
    ctx.setFont(FONT.section);
    ly.text(ctx, 'UP NEXT', { x: PAD });
    ly.gap(GAP);

    if (_permState !== 'granted') {
      ctx.setFont(FONT.small);
      ctx.fillText('Open Calendar to grant access.', PAD, ly.y);
      return;
    }

    var todayKey = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
    var keys = Object.keys(_events).filter(function(k) { return k >= todayKey; });
    keys.sort();

    var upcoming = [];
    for (var ki = 0; ki < keys.length && upcoming.length < 8; ki++) {
      var list = _events[keys[ki]] || [];
      for (var ei = 0; ei < list.length && upcoming.length < 8; ei++) {
        upcoming.push({ key: keys[ki], ev: list[ei] });
      }
    }

    if (upcoming.length === 0) {
      ctx.setFont(FONT.small);
      ctx.fillText(_syncing ? 'Loading...' : 'No upcoming events.', PAD, ly.y);
      return;
    }

    var rowH = 32;
    var availH = H - ly.y - PAD;
    var maxRows = Math.max(1, Math.floor(availH / rowH));

    ctx.setFont(FONT.body);
    var tm = ctx.measureText('Mg');
    var dateColW = 92;

    for (var i = 0; i < upcoming.length && i < maxRows; i++) {
      var u = upcoming[i];
      var iy = ly.y + i * rowH;
      var midY = iy + Math.floor((rowH - tm.height) / 2);

      var parts = u.key.split('-');
      var dd = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
      var label;
      var dayDelta = Math.floor((dd - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      if (dayDelta === 0) label = 'Today';
      else if (dayDelta === 1) label = 'Tmrw';
      else label = dayNames[dd.getDay()] + ' ' + dd.getDate();

      var tl = timeLabel(u.ev);
      var text = (tl ? tl + ' ' : '') + u.ev.title;

      ctx.setFont(FONT.small);
      ctx.fillText(label, PAD, midY + 2);
      ctx.setFont(FONT.body);
      var trunc = truncateText(ctx, text, W - PAD - dateColW - PAD);
      ctx.fillText(trunc, PAD + dateColW, midY);
    }

    if (upcoming.length > maxRows) {
      ctx.setFont(FONT.small);
      var more = '+ ' + (upcoming.length - maxRows) + ' more';
      var mm = ctx.measureText(more);
      ctx.fillText(more, W - PAD - mm.width, ly.y + maxRows * rowH + GAP);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
