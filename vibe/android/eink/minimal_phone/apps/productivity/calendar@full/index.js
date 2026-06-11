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

// Compose/edit lives in its own widget (app.eventedit@full). We publish a
// payload to cacheShared('calCompose') and navigate; it writes via the
// provider and sets cacheShared('calDirty') before returning, which we pick
// up in render() to reload.
function navCompose(env, payload) {
  env.cacheShared('calCompose', payload);
  env.navigate('app.eventedit@full()');
}

function openNew(env) {
  var st = env.state;
  navCompose(env, {
    mode: 'new',
    date: { y: st.viewYear, m: st.viewMonth, d: st.selectedDay },
    calId: env.cacheShared('calLastCalId')
  });
}

function openEdit(env, ev) {
  var d = new Date(ev.start);
  navCompose(env, {
    mode: 'edit',
    eventId: ev.id,
    calId: ev.calId,
    title: ev.title,
    allDay: ev.allDay,
    start: ev.start,
    end: ev.end,
    date: ev.allDay
      ? { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate() }
      : { y: d.getFullYear(), m: d.getMonth(), d: d.getDate() }
  });
}

module.exports = {
  name: 'app.calendar',
  params: {},

  init(env) {
    var now = env.system.time;
    // View state always resets to today on open.
    env.state.viewYear = now.getFullYear();
    env.state.viewMonth = now.getMonth();
    env.state.selectedDay = now.getDate();
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    var now = env.system.time;

    // Reload after the compose widget reported a write.
    if (env.cacheShared('calDirty')) {
      env.cacheShared('calDirty', null);
      reloadCurrent(env);
    }

    if (isEmbedded(env)) {
      var cs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      ensureSync(env, cs, cs + 45 * 86400000);
      this._renderCompact(ctx, env, now);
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

        // Tap the row (not the delete button) to edit.
        env.hitZone(PAD, evY, W - PAD * 2 - delBtnSize - GAP, evRowH, 'edit_' + ei);
        if (env.input.hit === 'edit_' + ei) openEdit(env, ev);

        drawIconButton(ctx, env, 'close', W - PAD - delBtnSize, evY + Math.floor((evRowH - delBtnSize) / 2), delBtnSize, delBtnSize, 'del_' + ei, { ghost: true });
        if (env.input.hit === 'del_' + ei) deleteEvent(env, ev);
        y += evRowH;
      }
    }

    y += GAP;

    // Add event — opens the compose widget
    var canAdd = !!_writeCal;
    drawButton(ctx, env, canAdd ? '+ Add Event' : 'No writable calendar', PAD, y, W - PAD * 2, 48, 'add_event');
    if (canAdd && env.input.hit === 'add_event') openNew(env);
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
