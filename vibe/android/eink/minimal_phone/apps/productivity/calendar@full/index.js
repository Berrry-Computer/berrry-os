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
var _observer = null;       // null=not tried, -1=unsupported, >=0 live handle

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

var MONTHS = ['January','February','March','April','May','June',
              'July','August','September','October','November','December'];
var MON3 = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
var DOW3 = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
var DOW_FULL = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

function localKey(y, m, d) {
  var dd = new Date(y, m, d);
  return dd.getFullYear() + '-' + pad2(dd.getMonth() + 1) + '-' + pad2(dd.getDate());
}
function byStart(a, b) { return (a.start || 0) - (b.start || 0); }
function eventsOn(y, m, d) {
  return (_events[localKey(y, m, d)] || []).slice().sort(byStart);
}

// Move the focused date (viewYear/Month/selectedDay) by `days`, normalizing.
function shiftDate(st, days) {
  var d = new Date(st.viewYear, st.viewMonth, st.selectedDay + days);
  st.viewYear = d.getFullYear();
  st.viewMonth = d.getMonth();
  st.selectedDay = d.getDate();
}

// Permission / loading gate shared by all views. Returns true if it drew the
// gate (caller should stop), false when access is granted.
function drawPermGate(ctx, env, y) {
  if (_permState === 'granted') return false;
  ctx.setFont(FONT.small);
  ctx.setColor('#000000');
  ctx.fillText(_permState === 'asked'
    ? 'Calendar access needed — tap Grant'
    : 'Checking calendar access...', PAD, y);
  if (_permState === 'asked') {
    drawButton(ctx, env, 'Grant access', PAD, y + FONT.small + GAP, env.w - PAD * 2, 48, 'grant');
    if (env.input.hit === 'grant') { _permState = 'unknown'; scheduleRerender(env); }
  }
  return true;
}

// One agenda row: bullet + time + title, with a delete button. Row tap edits,
// X deletes. Ids are keyed by ev.id so they're unique across the screen.
function drawAgendaEvent(ctx, env, ev, x, y, w, rowH) {
  var del = 44;
  ctx.setColor('#000000');
  ctx.fillCircle(x + 4, y + Math.floor(rowH / 2), 3);
  ctx.setFont(FONT.body);
  var fm = ctx.measureText('Mg');
  var tl = timeLabel(ev);
  var label = (tl ? tl + '  ' : '') + ev.title;
  var t = truncateText(ctx, label, w - 16 - del - GAP);
  ctx.fillText(t, x + 16, y + Math.floor((rowH - fm.height) / 2));
  env.hitZone(x, y, w - del - GAP, rowH, 'edit_' + ev.id);
  if (env.input.hit === 'edit_' + ev.id) openEdit(env, ev);
  drawIconButton(ctx, env, 'close', x + w - del, y + Math.floor((rowH - del) / 2), del, del, 'del_' + ev.id, { ghost: true });
  if (env.input.hit === 'del_' + ev.id) deleteEvent(env, ev);
}

function loadRange(env, start, end) {
  if (_syncing) return;
  _syncing = true;
  _syncError = null;
  // Pad the fetched window by a week each side so day/week navigation within
  // (and just across) the focus period reuses the cache instead of refetching.
  var PAD7 = 7 * 86400000;
  var qStart = start - PAD7, qEnd = end + PAD7;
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
    return calProvider.listEvents(env, { start: qStart, end: qEnd });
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
    _rangeStart = qStart;
    _rangeEnd = qEnd;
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

// Register a one-shot live observer once access is granted. On any external
// change (Google sync, edits elsewhere) we invalidate + reload. Returns -1 on
// old bridges with no observe support — we just stop retrying then.
function ensureObserver(env) {
  if (_observer !== null || _permState !== 'granted') return;
  var h = calProvider.observeEvents(env, function() { reloadCurrent(env); });
  _observer = (h != null && h >= 0) ? h : -1;
}

// Permission gate + load. Re-checks permission every render until granted
// (Android's grant result isn't observed, so we poll via re-render).
function ensureSync(env, start, end) {
  if (_permState === 'granted') {
    ensureObserver(env);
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
    var st = env.state;
    if (!st.viewMode) st.viewMode = 'month';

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

    var range = this._range(env);
    ensureSync(env, range.start, range.end);
    var y = this._drawChrome(ctx, env, range, now);

    if (st.viewMode === 'day') this._renderDay(ctx, env, y, now);
    else if (st.viewMode === 'week') this._renderWeek(ctx, env, y, now);
    else this._renderMonth(ctx, env, y, now);

    this._tickTimers(env);
  },

  // {start, end, title} for the current view mode.
  _range: function(env) {
    var st = env.state;
    var mode = st.viewMode || 'month';
    if (mode === 'month') {
      return {
        start: new Date(st.viewYear, st.viewMonth, 1).getTime(),
        end: new Date(st.viewYear, st.viewMonth + 1, 1).getTime(),
        title: MONTHS[st.viewMonth] + ' ' + st.viewYear
      };
    }
    if (mode === 'day') {
      var d0 = new Date(st.viewYear, st.viewMonth, st.selectedDay);
      return {
        start: d0.getTime(), end: d0.getTime() + 86400000,
        title: DOW3[d0.getDay()] + ', ' + MON3[d0.getMonth()] + ' ' + d0.getDate()
      };
    }
    var sel = new Date(st.viewYear, st.viewMonth, st.selectedDay);
    var ws = new Date(st.viewYear, st.viewMonth, st.selectedDay - sel.getDay());
    var we = new Date(ws.getTime() + 6 * 86400000);
    var title = MON3[ws.getMonth()] + ' ' + ws.getDate() + ' – ' +
                (we.getMonth() === ws.getMonth() ? '' : MON3[we.getMonth()] + ' ') + we.getDate();
    return { start: ws.getTime(), end: ws.getTime() + 7 * 86400000, title: title };
  },

  // Header carries Back + the D/W/M switcher; a thin nav band below holds the
  // prev/next chevrons (screen edges, big targets) flanking a centered Today.
  // Returns content-top y.
  _drawChrome: function(ctx, env, range, now) {
    var st = env.state, W = env.w;
    var mode = st.viewMode || 'month';

    // Actions lay out right-to-left, so pass [M,W,D] to read "D W M".
    var y = drawHeader(ctx, env, range.title, { actions: [
      { label: 'M', id: 'vm_month', filled: mode === 'month' },
      { label: 'W', id: 'vm_week',  filled: mode === 'week'  },
      { label: 'D', id: 'vm_day',   filled: mode === 'day'   }
    ]});
    if (env.input.hit === 'vm_day') st.viewMode = 'day';
    else if (env.input.hit === 'vm_week') st.viewMode = 'week';
    else if (env.input.hit === 'vm_month') st.viewMode = 'month';

    // Nav band: ‹            Today            ›
    var bandH = 48, chev = 48, cy = y + Math.floor((bandH - chev) / 2);
    drawIconButton(ctx, env, 'chevron_left', PAD, cy, chev, chev, 'cal_prev', { ghost: true });
    drawIconButton(ctx, env, 'chevron_right', W - PAD - chev, cy, chev, chev, 'cal_next', { ghost: true });
    var todayW = 112;
    drawButton(ctx, env, 'Today', Math.floor((W - todayW) / 2), y, todayW, bandH, 'cal_today');

    if (env.input.hit === 'cal_today') {
      st.viewYear = now.getFullYear(); st.viewMonth = now.getMonth(); st.selectedDay = now.getDate();
    }
    var goPrev = env.input.hit === 'cal_prev' || env.input.key === 'ArrowLeft';
    var goNext = env.input.hit === 'cal_next' || env.input.key === 'ArrowRight';
    if (goPrev || goNext) {
      var dir = goNext ? 1 : -1;
      if ((st.viewMode || 'month') === 'month') {
        st.viewMonth += dir;
        if (st.viewMonth < 0) { st.viewMonth = 11; st.viewYear--; }
        if (st.viewMonth > 11) { st.viewMonth = 0; st.viewYear++; }
        st.selectedDay = 1;
      } else if (st.viewMode === 'week') {
        shiftDate(st, 7 * dir);
      } else {
        shiftDate(st, dir);
      }
    }
    return y + bandH + GAP * 2;
  },

  _renderMonth: function(ctx, env, y, now) {
    var W = env.w;
    var st = env.state;
    var todayY = now.getFullYear();
    var todayM = now.getMonth();
    var todayD = now.getDate();

    // Up/Down move the selection by a week (Left/Right handled by chrome).
    if (env.input.key === 'ArrowUp' && st.selectedDay > 7) st.selectedDay -= 7;
    if (env.input.key === 'ArrowDown') {
      var maxDay = new Date(st.viewYear, st.viewMonth + 1, 0).getDate();
      if (st.selectedDay + 7 <= maxDay) st.selectedDay += 7;
    }

    var months = MONTHS;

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
      var r = 17;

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
        var nd = Math.min(_events[dateKey].length, 3);
        var dgap = 7, dx0 = cx - ((nd - 1) * dgap) / 2;
        for (var di = 0; di < nd; di++) ctx.fillCircle(dx0 + di * dgap, cy + r + 4, 2);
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
    var evRowH = Math.max(evMetrics.height + GAP * 2, 52);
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

  // Day view: scrollable agenda of the selected day + add button.
  _renderDay: function(ctx, env, y, now) {
    var W = env.w, H = env.h, st = env.state;
    if (drawPermGate(ctx, env, y)) return;

    var evs = eventsOn(st.viewYear, st.viewMonth, st.selectedDay);
    var addH = 56, rowH = 44;
    var listH = H - y - addH - GAP;

    if (evs.length === 0) {
      ctx.setFont(FONT.small); ctx.setColor('#000000');
      ctx.fillText(_syncing ? 'Loading...' : (_syncError ? ('Error: ' + _syncError) : 'No events'), PAD, y);
    } else {
      scrollList(ctx, env, {
        items: evs, y: y, h: listH, rowH: rowH, stateKey: 'dayScroll',
        renderItem: function(i, x, iy, w) { drawAgendaEvent(ctx, env, evs[i], x, iy, w, rowH); }
      });
    }

    var canAdd = !!_writeCal;
    var by = H - addH;
    drawButton(ctx, env, canAdd ? '+ Add Event' : 'No writable calendar', PAD, by, W - PAD * 2, 48, 'add_event');
    if (canAdd && env.input.hit === 'add_event') openNew(env);
  },

  // Week view: 7 stacked day sections (header + events), scrollable. Tapping
  // a day's "+" adds an event on that day; tapping an event edits it.
  _renderWeek: function(ctx, env, y, now) {
    var W = env.w, H = env.h, st = env.state;
    if (drawPermGate(ctx, env, y)) return;

    var sel = new Date(st.viewYear, st.viewMonth, st.selectedDay);
    var ws = new Date(st.viewYear, st.viewMonth, st.selectedDay - sel.getDay());
    var todayKey = localKey(now.getFullYear(), now.getMonth(), now.getDate());

    var items = [];
    for (var i = 0; i < 7; i++) {
      var d = new Date(ws.getFullYear(), ws.getMonth(), ws.getDate() + i);
      items.push({ kind: 'day', date: d });
      var evs = eventsOn(d.getFullYear(), d.getMonth(), d.getDate());
      if (evs.length === 0) items.push({ kind: 'empty' });
      else for (var j = 0; j < evs.length; j++) items.push({ kind: 'event', ev: evs[j] });
    }

    var rowH = 40;
    scrollList(ctx, env, {
      items: items, y: y, h: H - y - PAD, rowH: rowH, stateKey: 'weekScroll',
      renderItem: function(i, x, iy, w) {
        var it = items[i];
        if (it.kind === 'day') {
          var key = localKey(it.date.getFullYear(), it.date.getMonth(), it.date.getDate());
          ctx.setFont(FONT.section); ctx.setColor('#000000');
          var lbl = DOW3[it.date.getDay()] + ' ' + it.date.getDate();
          ctx.fillText(lbl, x, iy + Math.floor((rowH - FONT.section) / 2));
          if (key === todayKey) ctx.fillRect(x, iy + rowH - 4, ctx.measureText(lbl).width, 2);
          var aw = 40;
          drawButton(ctx, env, '+', x + w - aw, iy + Math.floor((rowH - 36) / 2), aw, 36, 'addday_' + key);
          if (env.input.hit === 'addday_' + key) {
            st.viewYear = it.date.getFullYear();
            st.viewMonth = it.date.getMonth();
            st.selectedDay = it.date.getDate();
            openNew(env);
          }
        } else if (it.kind === 'empty') {
          ctx.setFont(FONT.small); ctx.setColor('#000000');
          ctx.fillText('—', x + 16, iy + Math.floor((rowH - FONT.small) / 2));
        } else {
          drawAgendaEvent(ctx, env, it.ev, x + 12, iy, w - 12, rowH);
        }
      }
    });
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
    if (_observer != null && _observer >= 0) {
      calProvider.unobserve(env, _observer);
    }
    _observer = null;  // re-register on next open
  }
};
