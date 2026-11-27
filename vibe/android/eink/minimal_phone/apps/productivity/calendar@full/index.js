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

var calProvider = require('./calendar');

var _events = {};          // dateKey "YYYY-MM-DD" -> [ev]
var _cals = [];            // calendars from the provider
var _calsLoaded = false;   // listCalendars answered (even with an empty list)
var _writeCal = null;      // first writable calendar {id, tz} (month-view gate)
var _syncing = false;
var _syncError = null;
var _permState = 'unknown'; // 'unknown' | 'granted' | 'asked'
var _rangeStart = null;     // currently-loaded window [start, end)
var _rangeEnd = null;
var _deviceTz = null;       // device IANA zone, fetched once for writes
var _storeRevision = null;
var _generation = 0;
var _observer = null;       // null=not tried, -1=unsupported, >=0 live handle
var _upcoming = [];         // compact Up Next rows, for onInput taps
var _loadSeq = 0;           // bumped whenever _events changes (page layer versions)

// The tree is the full-screen view only: embedded (a modal, the home page)
// this app draws its compact view by hand, even when the parent would let a
// child reconcile its own tree (env.retained).
function fullTree(env) { return uiTreeMode(env) && !isEmbedded(env); }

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

// Start time in the Settings clock format (12h/24h), '' for all-day events.
function timeLabel(env, ev) {
  if (ev.allDay) return '';
  return formatClockTime(env, ev.start);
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
    ? 'Calendar access needed - tap Grant'
    : 'Checking calendar access...', PAD, y);
  if (_permState === 'asked') {
    var grantH = uiTouchSize(env, 48, { min: 48, max: 72 });
    drawButton(ctx, env, 'Grant access', PAD, y + FONT.small + GAP, env.w - PAD * 2, grantH, 'grant');
  }
  return true;
}

// The bottom "+ Add Event" button, shared by all three views. With no writable
// calendar it is not a button at all: the slot says why instead of offering a
// tap that does nothing (read-only Google/holiday calendars, or none yet).
function drawAddEvent(ctx, env, x, y, w, h) {
  // Day view leaves the color white (event block titles); drawButton strokes
  // in the current color, so the button used to vanish there.
  ctx.setColor('#000000');
  if (_writeCal) { drawButton(ctx, env, '+ Add Event', x, y, w, h, 'add_event'); return; }
  var msg = !_calsLoaded ? 'Loading calendars...'
    : (_cals.length ? 'Read-only calendars - can\'t add events here'
                    : 'No calendar account - add one in your phone settings');
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var lines = wrapText(ctx, msg, w);
  var lh = ctx.measureText('Mg').height;
  var ty = y + Math.floor((h - lines.length * lh) / 2);
  for (var i = 0; i < lines.length; i++) centerText(ctx, lines[i], ty + i * lh, env.w);
}

// One agenda row: bullet + time + title, with a delete button. Row tap edits,
// X deletes. Ids are keyed by ev.id so they're unique across the screen.
function drawAgendaEvent(ctx, env, ev, x, y, w, rowH) {
  var del = uiTouchSize(env, 44, { min: 44, max: 60 });
  var bulletR = uiSize(3, env, { min: 3, max: 5 });
  ctx.setColor('#000000');
  ctx.fillCircle(x + bulletR + 1, y + Math.floor(rowH / 2), bulletR);
  ctx.setFont(FONT.body);
  var fm = ctx.measureText('Mg');
  var tl = timeLabel(env, ev);
  var label = (tl ? tl + '  ' : '') + ev.title;
  var labelX = x + uiSize(16, env, { min: 16, max: 24 });
  var t = truncateText(ctx, label, w - (labelX - x) - del - GAP);
  ctx.fillText(t, labelX, y + Math.floor((rowH - fm.height) / 2));
  env.hitZone(x, y, w - del - GAP, rowH, 'edit_' + ev.id);
  drawIconButton(ctx, env, 'close', x + w - del, y + Math.floor((rowH - del) / 2), del, del, 'del_' + ev.id, { ghost: true });
}

// E-ink friendly paged agenda: renders event rows in [top, bottom), paging by
// HALF a screen per swipe-up/down (or Arrow Up/Down) — no continuous scroll, so
// the panel makes one clean refresh per page. Draws small up/down chevrons when
// more rows exist off-screen. Shared by Week (selected day) and Day-list paths.
function pagedAgenda(ctx, env, evs, top, bottom, scrollKey) {
  var st = env.state, W = env.w;
  var rowH = uiTouchSize(env, 48, { min: 48, max: 72 });
  var areaH = bottom - top;
  var visible = Math.max(1, Math.floor(areaH / rowH));
  var half = Math.max(1, Math.floor(visible / 2));
  var maxOff = Math.max(0, evs.length - visible);
  if (st[scrollKey] == null) st[scrollKey] = 0;
  // Only render can measure the page, so publish the step for onInput.
  env.cache('_calAgenda:' + scrollKey, { half: half, maxOff: maxOff });
  if (st[scrollKey] > maxOff) st[scrollKey] = maxOff;
  if (st[scrollKey] < 0) st[scrollKey] = 0;
  var off = st[scrollKey];

  ctx.clip(0, top, W, areaH);
  for (var i = 0; i < visible && off + i < evs.length; i++) {
    drawAgendaEvent(ctx, env, evs[off + i], PAD, top + i * rowH, W - PAD * 2, rowH);
  }
  ctx.unclip();

  ctx.setColor('#000000');
  var arrowW = uiSize(12, env, { min: 12, max: 18 });
  var arrowPad = uiSize(10, env, { min: 10, max: 16 });
  if (off > 0) ctx.fillPolygon([W - PAD, top + arrowPad, W - PAD - arrowW, top + arrowPad, W - PAD - Math.floor(arrowW / 2), top + 2]);
  if (off < maxOff) ctx.fillPolygon([W - PAD, bottom - arrowPad, W - PAD - arrowW, bottom - arrowPad, W - PAD - Math.floor(arrowW / 2), bottom - 2]);
}

function loadRange(env, start, end) {
  if (_syncing) return;
  _syncing = true;
  _syncError = null;
  var generation = _generation;
  var managed = calProvider.storeManaged(env);
  var revision = calProvider.revision(env);
  // Pad the fetched window by a week each side so day/week navigation within
  // (and just across) the focus period reuses the cache instead of refetching.
  var PAD7 = 7 * 86400000;
  var qStart = start - PAD7, qEnd = end + PAD7;
  var calsP = _cals.length ? Promise.resolve(_cals)
                           : calProvider.listCalendars(env);
  calsP.then(function(cals) {
    if (generation !== _generation) return [];
    _cals = cals;
    _calsLoaded = true;
    if (!_writeCal) {
      for (var i = 0; i < cals.length; i++) {
        if (cals[i].writable) { _writeCal = { id: cals[i].id, tz: cals[i].tz }; break; }
      }
    }
    // The store's zone is re-read every load where it is cheap (iOS); the
    // Android lookup is async JNI and runs once.
    if (managed || !_deviceTz) calProvider.deviceTimezone(env, function(tz) { _deviceTz = tz; });
    return calProvider.listEvents(env, { start: qStart, end: qEnd });
  }).then(function(list) {
    if (generation !== _generation) return;
    if (managed && revision !== calProvider.revision(env)) {
      _syncing = false; reloadCurrent(env); return;
    }
    if (managed) _permState = 'granted';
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
    _loadSeq++;
    _rangeStart = qStart;
    _rangeEnd = qEnd;
    _syncing = false;
    env.log('calendar: loaded ' + list.length + ' events');
    scheduleRerender(env);
  })['catch'](function(err) {
    if (generation !== _generation) return;
    if (managed) { _permState = 'asked'; _events = {}; _cals = []; _calsLoaded = false; _writeCal = null; }
    _syncError = String(err);
    _loadSeq++;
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
  if (calProvider.storeManaged(env)) {
    if (_permState !== 'asked' && !_syncing && !rangeCovers(start, end)) loadRange(env, start, end);
    return;
  }
  if (_permState === 'granted') {
    ensureObserver(env);
    if (!_syncing && !rangeCovers(start, end)) loadRange(env, start, end);
    return;
  }
  calProvider.checkAccess(env, function(granted) {
    if (granted) {
      _permState = 'granted';
      loadRange(env, start, end);
      return;
    }
    if (_permState === 'unknown') {
      _permState = 'asked';
      calProvider.requestAccess(env, function() {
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
  // eventedit is a navigable singleton (init runs once); bump a token so it
  // re-seeds from this payload on every open instead of showing the last event.
  payload._token = (env.cacheShared('calComposeSeq') || 0) + 1;
  env.cacheShared('calComposeSeq', payload._token);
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

// Row tap opens the read-only details screen (rows truncate; it wraps and
// shows location + notes). Edit/Delete live there.
function openView(env, ev) {
  var cal = null;
  for (var i = 0; i < _cals.length; i++) if (_cals[i].id === ev.calId) { cal = _cals[i]; break; }
  var tok = (env.cacheShared('calViewSeq') || 0) + 1;
  env.cacheShared('calViewSeq', tok);
  env.cacheShared('calView', {
    _token: tok, id: ev.id, calId: ev.calId, title: ev.title,
    start: ev.start, end: ev.end, allDay: ev.allDay,
    location: ev.location || '', desc: ev.desc || '',
    calName: cal ? cal.name : '', writable: cal ? !!cal.writable : !!_writeCal
  });
  env.navigate('app.eventview@full()');
}

// --- Swipe pages (env.layer) ------------------------------------------------
// Each view (month / week / day) is a run of pages with an integer index; the
// content below the chrome is drawn as env.layer('cal:<mode>:<index>'). On an
// LCD (layer cadence "vsync") both neighbours are drawn ahead, off screen, so
// a horizontal drag slides cached pixels under the finger (stdlib
// pageSwipeInput) and the first render lands after the settle. On e-ink
// (cadence "ink") nothing is drawn ahead and a swipe turns the page in one
// refresh, as before. With no env.layer the page is drawn directly.

var DAY_MS = 86400000;
function utcDays(y, m, d) { return Math.round(Date.UTC(y, m, d) / DAY_MS); }

// Page index of the view in `v` ({viewYear, viewMonth, selectedDay}).
function pageIdx(v, mode) {
  if (mode === 'month') return v.viewYear * 12 + v.viewMonth;
  var days = utcDays(v.viewYear, v.viewMonth, v.selectedDay);
  if (mode === 'day') return days;
  // Weeks start on Sunday; 1970-01-04 (day 3) was one.
  return Math.floor((days - 3) / 7);
}

// The view `k` pages away, the way the chevrons move it: a month lands on its
// 1st, a week keeps the weekday, a day is a day.
function viewAt(v, mode, k) {
  if (mode === 'month') {
    var mi = v.viewYear * 12 + v.viewMonth + k;
    return { viewYear: Math.floor(mi / 12), viewMonth: ((mi % 12) + 12) % 12,
             selectedDay: k ? 1 : v.selectedDay };
  }
  var d = new Date(v.viewYear, v.viewMonth, v.selectedDay + (mode === 'week' ? 7 : 1) * k);
  return { viewYear: d.getFullYear(), viewMonth: d.getMonth(), selectedDay: d.getDate() };
}

function pageKey(mode, idx) { return 'cal:' + mode + ':' + idx; }

function setView(st, v) {
  st.viewYear = v.viewYear; st.viewMonth = v.viewMonth; st.selectedDay = v.selectedDay;
}

// Run fn with the state pointed at view `v`, then put everything the page
// renderers touch back: a drawn-ahead neighbour must not move the real view,
// its scroll clamps or the scroll steps onInput reads.
var _VIEW_CACHE = ['_calDayScroll', '_calAgenda:weekAgendaScroll'];
function withView(env, v, fn) {
  var st = env.state;
  var saved = { viewYear: st.viewYear, viewMonth: st.viewMonth, selectedDay: st.selectedDay,
                dayScrollPx: st.dayScrollPx, weekAgendaScroll: st.weekAgendaScroll };
  var cached = [];
  for (var i = 0; i < _VIEW_CACHE.length; i++) cached.push(env.cache(_VIEW_CACHE[i]));
  setView(st, v);
  try { fn(); } finally {
    for (var k in saved) st[k] = saved[k];
    for (var j = 0; j < _VIEW_CACHE.length; j++) env.cache(_VIEW_CACHE[j], cached[j] == null ? null : cached[j]);
  }
}

module.exports = {
  name: 'app.calendar',
  params: {},

  init(env) {
    if (!calProvider.available(env)) return;   // no CalendarProvider off Android
    _generation++; _syncing = false; _permState = 'unknown';
    _cals = []; _calsLoaded = false; _writeCal = null; _events = {}; _rangeStart = null; _rangeEnd = null;
    var now = env.system.time;
    // View state always resets to today on open.
    env.state.viewYear = now.getFullYear();
    env.state.viewMonth = now.getMonth();
    env.state.selectedDay = now.getDate();
  },

  // Retained tree (uiTreeMode, full screen): the header, the nav band and the
  // page content as a ui.pager whose page index is the view's (pageIdx), one
  // kept canvas per page. Embedded (home) and hosts without the tree keep the
  // immediate render below, env.layer pages and all.
  layout(env) {
    if (!calProvider.available(env) || !fullTree(env)) return null;
    calFrame(env, this);
    return calTree(env, this);
  },

  render(ctx, env) {
    if (!calProvider.available(env)) {
      drawUnavailable(ctx, env, 'Calendar',
                      'Calendar is unavailable on this device.');
      return;
    }
    if (fullTree(env)) { ctx.clear('#FFFFFF'); return; }
    if (calProvider.storeManaged(env)) {
      var revision = calProvider.revision(env);
      if (revision !== _storeRevision) {
        _storeRevision = revision; _cals = []; _calsLoaded = false; _writeCal = null; reloadCurrent(env);
      }
    }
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

    var range = this._range(env);
    var animate = !!env.layer && layersAnimate(env);
    if (animate) {
      // Both neighbours are drawn ahead, so fetch their events as well.
      ensureSync(env, this._range(env, viewAt(st, st.viewMode, -1)).start,
                 this._range(env, viewAt(st, st.viewMode, 1)).end);
    } else {
      ensureSync(env, range.start, range.end);
    }
    var y = this._drawChrome(ctx, env, range, now);
    this._renderPages(ctx, env, y, now, animate);

    this._tickTimers(env);
  },

  // All input lives here; render() is draw-only. Every tappable id in this app
  // is a stable string (day_N, vm_x, edit_X, del_X, wkday_N, ...), so the
  // handler needs no geometry -- except the paged scroll steps, which render
  // publishes through env.cache.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    if (!calProvider.available(env)) return false;
    if (isEmbedded(env)) {
      // Up Next rows (compact view) open the details screen.
      var uh = env.input && env.input.hit;
      if (uh && uh.indexOf('up_') === 0) {
        var ue = _upcoming[parseInt(uh.slice(3), 10)];
        if (ue) { openView(env, ue); return true; }
      }
      return false;
    }

    var st = env.state;
    var input = env.input || {};
    var hit = input.hit;
    var now = env.system.time;
    if (!st.viewMode) st.viewMode = 'month';

    if (handleBack(env)) return true;

    if (hit === 'grant') { _permState = 'unknown'; scheduleRerender(env); return true; }

    // VSYNC: the page follows the finger and settles (null on e-ink, where
    // the swipe below turns it in one refresh).
    var live = fullTree(env) ? this._treeSwipe(env) : this._liveSwipe(env);
    if (live) return { handled: live.handled, repaint: live.repaint };

    var changed = false;

    // --- Chrome -----------------------------------------------------------
    if (hit === 'cal_today') {
      st.viewYear = now.getFullYear(); st.viewMonth = now.getMonth(); st.selectedDay = now.getDate();
      changed = true;
    }
    if (hit && hit.indexOf('vm_') === 0) {
      var vm = hit.slice(3);
      if (vm === 'day' || vm === 'week' || vm === 'month') { st.viewMode = vm; changed = true; }
    }

    // Swipe left = forward in time (next), swipe right = back (prev) — matches
    // the terminal's swipe-to-switch feel. Vertical swipes scroll content.
    var sw = input.swipe;
    // One finger, one page: a fling from a finger that already turned the
    // page live must not turn it again.
    if (sw && sw.active && gestureSpent(env)) sw = null;
    var swPrev = sw && sw.active && sw.dir === 'right';
    var swNext = sw && sw.active && sw.dir === 'left';
    // A slow horizontal drag across the page (no fling) turns it on release
    // too: on e-ink that is the stepwise form of the live swipe.
    var dr = input.drag;
    if (!(input.swipe && input.swipe.active) && dr && dr.ended && !gestureSpent(env)) {
      var band = env.cache('_calBand');
      var ddx = (dr.x || 0) - (dr.startX || 0), ddy = (dr.y || 0) - (dr.startY || 0);
      if (Math.abs(ddx) >= Math.max(72, Math.round(env.w * 0.16)) &&
          Math.abs(ddx) > Math.abs(ddy) * 1.15 &&
          (!band || dr.startY == null || dr.startY >= band.y)) {
        if (ddx < 0) swNext = true; else swPrev = true;
      }
    }
    if (swPrev || swNext) spendGesture(env);
    var goPrev = hit === 'cal_prev' || input.key === 'ArrowLeft' || swPrev;
    var goNext = hit === 'cal_next' || input.key === 'ArrowRight' || swNext;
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
      changed = true;
    }

    var mode = st.viewMode || 'month';
    var selEvents = eventsOn(st.viewYear, st.viewMonth, st.selectedDay);

    // --- Add button (all three views) -------------------------------------
    if (hit === 'add_event') {
      if (_writeCal) { openNew(env); return true; }
      return false;
    }

    // --- Event rows -------------------------------------------------------
    // Month lists rows by index; Day/Week key them by ev.id.
    var evRef = null;
    if (hit && (hit.indexOf('edit_') === 0 || hit.indexOf('del_') === 0)) {
      var key = hit.slice(hit.indexOf('_') + 1);
      if (mode === 'month') {
        var mi = parseInt(key, 10);
        if (!isNaN(mi) && mi >= 0 && mi < selEvents.length) evRef = selEvents[mi];
      } else {
        for (var e = 0; e < selEvents.length; e++) {
          if (String(selEvents[e].id) === key) { evRef = selEvents[e]; break; }
        }
      }
      if (evRef) {
        if (hit.indexOf('del_') === 0) deleteEvent(env, evRef);
        else openView(env, evRef);
        return true;
      }
    }

    if (mode === 'month') {
      // Up/Down move the selection by a week (Left/Right handled above).
      if (input.key === 'ArrowUp' && st.selectedDay > 7) { st.selectedDay -= 7; changed = true; }
      if (input.key === 'ArrowDown') {
        var maxDay = new Date(st.viewYear, st.viewMonth + 1, 0).getDate();
        if (st.selectedDay + 7 <= maxDay) { st.selectedDay += 7; changed = true; }
      }
      if (hit && hit.indexOf('day_') === 0) {
        var d = parseInt(hit.slice(4), 10);
        if (!isNaN(d)) {
          // Tap to select; tap the already-selected day to drill into Day view.
          if (st.selectedDay === d) { st.viewMode = 'day'; st.dayScrollPx = null; }
          else st.selectedDay = d;
          changed = true;
        }
      }
      return changed;
    }

    if (mode === 'day') {
      var dg = env.cache('_calDayScroll');
      if (dg && st.dayScrollPx != null) {
        var before = st.dayScrollPx;
        if (sw && sw.active) {
          if (sw.dir === 'up') st.dayScrollPx += dg.halfPage;
          else if (sw.dir === 'down') st.dayScrollPx -= dg.halfPage;
        }
        if (input.key === 'ArrowDown') st.dayScrollPx += dg.halfPage;
        if (input.key === 'ArrowUp') st.dayScrollPx -= dg.halfPage;
        if (st.dayScrollPx < 0) st.dayScrollPx = 0;
        if (st.dayScrollPx > dg.maxScroll) st.dayScrollPx = dg.maxScroll;
        if (st.dayScrollPx !== before) changed = true;
      }
      return changed;
    }

    // Week
    if (hit && hit.indexOf('wkday_') === 0) {
      var c = parseInt(hit.slice(6), 10);
      if (!isNaN(c) && c >= 0 && c < 7) {
        var sel = new Date(st.viewYear, st.viewMonth, st.selectedDay);
        var dd = new Date(st.viewYear, st.viewMonth, st.selectedDay - sel.getDay() + c);
        st.viewYear = dd.getFullYear(); st.viewMonth = dd.getMonth();
        st.selectedDay = dd.getDate(); st.weekAgendaScroll = 0;
        changed = true;
      }
    }
    var ag = env.cache('_calAgenda:weekAgendaScroll');
    if (ag && st.weekAgendaScroll != null) {
      var wb = st.weekAgendaScroll;
      if (sw && sw.active) {
        if (sw.dir === 'up') st.weekAgendaScroll += ag.half;
        else if (sw.dir === 'down') st.weekAgendaScroll -= ag.half;
      }
      if (input.key === 'ArrowDown') st.weekAgendaScroll += ag.half;
      if (input.key === 'ArrowUp') st.weekAgendaScroll -= ag.half;
      if (st.weekAgendaScroll > ag.maxOff) st.weekAgendaScroll = ag.maxOff;
      if (st.weekAgendaScroll < 0) st.weekAgendaScroll = 0;
      if (st.weekAgendaScroll !== wb) changed = true;
    }
    return changed;
  },

  // The page content below the chrome: the current page as an env.layer, and
  // on a VSYNC host both neighbours drawn ahead for a live swipe.
  _renderPages: function(ctx, env, y, now, animate) {
    var st = env.state, mode = st.viewMode || 'month', self = this;
    var draw = function() {
      if (mode === 'day') self._renderDay(ctx, env, y, now);
      else if (mode === 'week') self._renderWeek(ctx, env, y, now);
      else self._renderMonth(ctx, env, y, now);
    };
    if (!env.layer) { env.cache('_calBand', null); draw(); return; }
    var band = { x: 0, y: y, w: env.w, h: env.h - y };
    env.cache('_calBand', { y: band.y, h: band.h });
    // What a page shows besides its date: the loaded events, the access and
    // sync state, today, the clock format, the scroll offsets.
    var base = [mode, env.w, env.h, y, _loadSeq, _permState, _syncing, _syncError,
                _calsLoaded, !!_writeCal, localKey(now.getFullYear(), now.getMonth(), now.getDate()),
                clockUses24h(env)];
    if (mode === 'day') base.push(st.dayScrollPx, Math.floor(now.getTime() / 60000));
    if (mode === 'week') base.push(st.weekAgendaScroll);
    var version = function(v, pressed) {
      return base.concat([v.viewYear, v.viewMonth, v.selectedDay, pressed || null]);
    };
    var idx = pageIdx(st, mode);
    env.layer(pageKey(mode, idx), band, version(st, env.input && env.input.pressed), draw);
    if (!animate) return;
    var ahead = function(v) { return function() { withView(env, v, draw); }; };
    for (var k = -1; k <= 1; k += 2) {
      var v = viewAt(st, mode, k);
      env.layer(pageKey(mode, idx + k), band, version(v, null), ahead(v), { prefetch: true });
    }
  },

  // A live horizontal page drag (VSYNC only; null otherwise). The stdlib
  // pages an integer: calPage is the current view's index, and the view is
  // moved with it, or put back when the slide is cancelled.
  _liveSwipe: function(env) {
    if (!env.layer || typeof pageSwipeInput !== 'function') return null;
    var band = env.cache('_calBand');
    if (!band) return null;
    var st = env.state, mode = st.viewMode || 'month';
    var before = pageIdx(st, mode);
    st.calPage = before;
    var live = pageSwipeInput(env, {
      stateKey: 'calPage', min: before - 1, max: before + 1, y: band.y, h: band.h,
      layerKey: function(p) { return pageKey(mode, p); }
    });
    if (!live) return null;
    var after = st.calPage;
    if (after !== before) {
      if (live.changed) {
        env.cache('_calSwipeFrom', { viewYear: st.viewYear, viewMonth: st.viewMonth,
                                     selectedDay: st.selectedDay, idx: before });
        setView(st, viewAt(st, mode, after - before));
      } else {
        // Cancelled: back to the view the finger started on.
        var from = env.cache('_calSwipeFrom');
        setView(st, from && from.idx === after ? from : viewAt(st, mode, after - before));
      }
    }
    return live;
  },

  // The tree's pager (calTree): the same view mapping as _liveSwipe, for
  // the live drag on VSYNC and a fling / slow drag on INK. Arrow keys and the
  // chevrons stay in _handleInput. null when the pager did nothing.
  _treeSwipe: function(env) {
    var st = env.state, mode = st.viewMode || 'month';
    var before = pageIdx(st, mode);
    st.calPage = before;
    var live = uiPagerInput(env, 'cal_' + mode, { keys: false });
    if (!live) return null;
    var after = st.calPage;
    if (after !== before) {
      if (live.changed) {
        env.cache('_calSwipeFrom', { viewYear: st.viewYear, viewMonth: st.viewMonth,
                                     selectedDay: st.selectedDay, idx: before });
        setView(st, viewAt(st, mode, after - before));
      } else {
        var from = env.cache('_calSwipeFrom');
        setView(st, from && from.idx === after ? from : viewAt(st, mode, after - before));
      }
    }
    st.calPage = pageIdx(st, mode);
    if (!live.handled && !live.changed && !live.repaint) return null;
    return live;
  },

  // {start, end, title} for the current view mode (or for view `v`).
  _range: function(env, v) {
    var st = v || env.state;
    var mode = env.state.viewMode || 'month';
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
    var title = MON3[ws.getMonth()] + ' ' + ws.getDate() + ' - ' +
                (we.getMonth() === ws.getMonth() ? '' : MON3[we.getMonth()] + ' ') + we.getDate();
    return { start: ws.getTime(), end: ws.getTime() + 7 * 86400000, title: title };
  },

  // Header: Back + range title + Today. Nav band below: prev/next chevrons at
  // the screen edges flanking a full-width Day|Week|Month segmented control
  // (real words = usable touch targets). Returns content-top y.
  _drawChrome: function(ctx, env, range, now) {
    var st = env.state, W = env.w;
    var mode = st.viewMode || 'month';

    var y = drawHeader(ctx, env, range.title, { action: { label: 'Today', id: 'cal_today' } });

    // Nav band.
    var bandH = uiTouchSize(env, 48, { min: 48, max: 72 });
    var chev = uiTouchSize(env, 44, { min: 44, max: 64 });
    var cy = y;
    var navCols = layoutX(PAD, W - PAD * 2).split([chev, -1, chev], GAP);
    drawIconButton(ctx, env, 'chevron_left', navCols[0].x, cy, navCols[0].w, bandH, 'cal_prev', { ghost: true });
    drawIconButton(ctx, env, 'chevron_right', navCols[2].x, cy, navCols[2].w, bandH, 'cal_next', { ghost: true });

    // Segmented Day|Week|Month between the chevrons.
    var segX = navCols[1].x, segBarW = navCols[1].w;
    // Round 4: joined plain keys sharing one 2px edge; the current view is on.
    var segLabels = ['Day', 'Week', 'Month'], segModes = ['day', 'week', 'month'];
    drawSegmented(ctx, env, segLabels, segX, cy, segBarW, bandH, segModes.indexOf(mode),
      ['vm_day', 'vm_week', 'vm_month']);

    return y + bandH + GAP * 2;
  },

  _renderMonth: function(ctx, env, y, now) {
    var W = env.w, H = env.h;
    var st = env.state;
    var todayY = now.getFullYear();
    var todayM = now.getMonth();
    var todayD = now.getDate();

    var firstDay = new Date(st.viewYear, st.viewMonth, 1).getDay();
    var daysInMonth = new Date(st.viewYear, st.viewMonth + 1, 0).getDate();
    var isCurrentMonth = st.viewYear === todayY && st.viewMonth === todayM;
    var totalRows = Math.ceil((firstDay + daysInMonth) / 7);

    // Bottom block is pinned to the floor: the Add button sits on the baseline,
    // the selected day's agenda gets the spare vertical room, and the month
    // grid stays compact enough to scan on tall devices.
    var addH = uiTouchSize(env, 52, { min: 52, max: 78 });
    var addY = H - addH - GAP;

    // Day-of-week headers; today's column label is full black, the rest a quiet
    // gray (decoration only — the date numbers below stay full-contrast).
    var days = ['Su','Mo','Tu','We','Th','Fr','Sa'];
    var gridLeft = PAD;
    var gridW = W - PAD * 2;
    var gridCols = layoutX(gridLeft, gridW).cols(7);

    ctx.setFont(FONT.small);
    var m;
    for (var i = 0; i < 7; i++) {
      var cx0 = gridCols[i].x + gridCols[i].w / 2;
      m = ctx.measureText(days[i]);
      ctx.setColor('#000000');
      ctx.fillText(days[i], cx0 - m.width / 2, y);
    }
    y += m.height + GAP;
    ctx.setColor('#000000');
    ctx.fillRect(gridLeft, y, gridW, RULE);
    y += RULE + GAP;

    // Adaptive grid: reserve real room for the agenda, then cap day cells so
    // large screens do not turn the month into a sparse poster.
    var gridTop = y;
    var minCellH = uiTouchSize(env, 46, { min: 46, max: 72 });
    var maxCellH = uiSize(72, env, { min: 72, max: 110 });
    var minAgendaH = uiSize(168, env, { min: 168, max: 420 });
    var agendaGap = GAP * 2;
    var availableH = addY - GAP - gridTop;
    var targetCellH = Math.floor((availableH - minAgendaH - agendaGap) / totalRows);
    var cellH = clamp(targetCellH, minCellH, maxCellH);
    var gridH = cellH * totalRows;
    var gridStartY = gridTop;
    var agendaTop = gridStartY + gridH + agendaGap;

    // If a short viewport cannot satisfy the preferred agenda reservation,
    // shrink only as far as the minimum usable cell height requires.
    var maxAgendaTop = addY - GAP - uiSize(112, env, { min: 112, max: 220 });
    if (agendaTop > maxAgendaTop) {
      cellH = Math.max(minCellH, Math.floor((maxAgendaTop - gridTop - agendaGap) / totalRows));
      gridH = cellH * totalRows;
      agendaTop = gridTop + gridH + agendaGap;
    }

    for (var d = 1; d <= daysInMonth; d++) {
      var col = (firstDay + d - 1) % 7;
      var row = Math.floor((firstDay + d - 1) / 7);

      var cell = gridCols[col];
      var cx = cell.x + cell.w / 2;
      var cy = gridStartY + row * cellH + cellH / 2;

      var isToday = isCurrentMonth && d === todayD;
      var isSelected = d === st.selectedDay;
      var dateKey = st.viewYear + '-' + pad2(st.viewMonth + 1) + '-' + pad2(d);
      var hasEvents = _events[dateKey] && _events[dateKey].length > 0;

      env.hitZone(cell.x, gridStartY + row * cellH, cell.w, cellH, 'day_' + d);

      ctx.setFont(FONT.body);
      var txt = '' + d;
      var tm = ctx.measureText(txt);
      var markerPad = uiSize(7, env, { min: 7, max: 11 });
      var r = Math.min(
        Math.max(Math.ceil(tm.width / 2), Math.ceil(tm.height / 2)) + markerPad,
        Math.floor(cellH / 2) - uiSize(8, env, { min: 8, max: 14 }),
        Math.floor(cell.w / 2) - uiSize(6, env, { min: 6, max: 10 })
      );

      // Today = solid black disc (white number); selection = soft gray disc.
      if (isToday) {
        ctx.setColor('#000000'); ctx.fillCircle(cx, cy, r); ctx.setColor('#FFFFFF');
      } else if (isSelected) {
        ctx.setColor('#D0D0D0'); ctx.fillCircle(cx, cy, r); ctx.setColor('#000000');
      } else {
        ctx.setColor('#000000');
      }

      ctx.fillText(txt, cx - tm.width / 2, cy - tm.height / 2);

      if (hasEvents) {
        ctx.setColor('#000000');
        var nd = Math.min(_events[dateKey].length, 3);
        var dgap = uiSize(7, env, { min: 7, max: 12 });
        var dx0 = cx - ((nd - 1) * dgap) / 2;
        var dotY = Math.min(
          cy + r + uiSize(8, env, { min: 8, max: 12 }),
          gridStartY + row * cellH + cellH - uiSize(5, env, { min: 5, max: 8 })
        );
        for (var di = 0; di < nd; di++) ctx.fillCircle(dx0 + di * dgap, dotY, 2);
      }
    }

    // ---- Selected-day agenda band (pinned above the Add button) ----
    var selKey = st.viewYear + '-' + pad2(st.viewMonth + 1) + '-' + pad2(st.selectedDay);
    var selEvents = _events[selKey] || [];

    ctx.setColor('#000000');
    ctx.fillRect(PAD, agendaTop, W - PAD * 2, RULE);
    var by = agendaTop + RULE + GAP;

    ctx.setFont(FONT.section);
    var selDate = new Date(st.viewYear, st.viewMonth, st.selectedDay);
    var dateLabel = DOW_FULL[selDate.getDay()] + ', ' + MONTHS[st.viewMonth] + ' ' + st.selectedDay;
    var countText = '';
    if (_permState === 'granted' && selEvents.length) {
      countText = selEvents.length + (selEvents.length === 1 ? ' event' : ' events');
    }
    ctx.setFont(FONT.small);
    var cm = countText ? ctx.measureText(countText) : { width: 0 };
    ctx.setFont(FONT.section);
    ctx.fillText(truncateText(ctx, dateLabel, W - PAD * 2 - (countText ? cm.width + GAP : 0)), PAD, by);
    if (countText) {
      ctx.setFont(FONT.small);
      ctx.fillText(countText, W - PAD - cm.width, by + 4);
    }
    by += FONT.section + GAP;

    // Permission / loading status lives in the band.
    if (_permState !== 'granted') {
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      ctx.fillText(_permState === 'asked'
        ? 'Calendar access needed - tap Grant'
        : 'Checking calendar access...', PAD, by);
      if (_permState === 'asked') {
        drawButton(ctx, env, 'Grant access', PAD, addY, W - PAD * 2, addH, 'grant');
      }
      return;
    }

    ctx.setFont(FONT.body);
    var evMetrics = ctx.measureText('Mg');
    var evRowH = uiTouchSize(env, 44, { min: 44, max: 68 });
    var delBtnSize = uiTouchSize(env, 44, { min: 44, max: 60 });
    var bulletR = uiSize(3, env, { min: 3, max: 5 });
    var labelInset = uiSize(16, env, { min: 16, max: 24 });
    var listBottom = addY - GAP;

    if (_syncing && selEvents.length === 0) {
      ctx.setFont(FONT.small);
      ctx.fillText('Loading...', PAD, by);
    } else if (selEvents.length === 0) {
      ctx.setFont(FONT.small);
      ctx.fillText(_syncError ? ('Error: ' + _syncError) : 'No events', PAD, by);
    } else {
      var shown = 0;
      for (var ei = 0; ei < selEvents.length; ei++) {
        if (by + evRowH > listBottom) break;
        var ev = selEvents[ei];
        ctx.setColor('#000000');
        ctx.fillCircle(PAD + bulletR + 1, by + Math.floor(evRowH / 2), bulletR);

        var tl = timeLabel(env, ev);
        var label = (tl ? tl + '  ' : '') + ev.title;
        ctx.setFont(FONT.body);
        var lineText = truncateText(ctx, label, W - PAD * 2 - labelInset - delBtnSize - GAP);
        ctx.fillText(lineText, PAD + labelInset, by + Math.floor((evRowH - evMetrics.height) / 2));

        // Tap the row (not the delete button) to edit.
        env.hitZone(PAD, by, W - PAD * 2 - delBtnSize - GAP, evRowH, 'edit_' + ei);
        drawIconButton(ctx, env, 'close', W - PAD - delBtnSize, by + Math.floor((evRowH - delBtnSize) / 2), delBtnSize, delBtnSize, 'del_' + ei, { ghost: true });
        by += evRowH;
        shown++;
      }
      if (shown < selEvents.length) {
        ctx.setFont(FONT.small);
        ctx.fillText('+ ' + (selEvents.length - shown) + ' more', PAD, by + 2);
      }
    }

    drawAddEvent(ctx, env, PAD, addY, W - PAD * 2, addH);
  },

  // Day view: scrollable agenda of the selected day + add button.
  // Day view: a traditional hourly timeline. Hours run down the left gutter;
  // timed events are blocks positioned by start/duration. Drag (or Up/Down) to
  // scroll the 24h column; all-day events sit in a pinned band on top.
  _renderDay: function(ctx, env, y, now) {
    var W = env.w, H = env.h, st = env.state;
    if (drawPermGate(ctx, env, y)) return;

    var evs = eventsOn(st.viewYear, st.viewMonth, st.selectedDay);
    var timed = [], allday = [];
    for (var i = 0; i < evs.length; i++) (evs[i].allDay ? allday : timed).push(evs[i]);

    var isToday = localKey(st.viewYear, st.viewMonth, st.selectedDay) ===
                  localKey(now.getFullYear(), now.getMonth(), now.getDate());

    ctx.setFont(FONT.small);
    var gutter = PAD + ctx.measureText(clockUses24h(env) ? '23:00' : '12 PM').width + uiSize(18, env, { min: 18, max: 30 });
    var eventPad = uiSize(10, env, { min: 10, max: 18 });
    var bx = gutter + uiSize(6, env, { min: 6, max: 10 }), bw = W - PAD - bx;

    // Pinned all-day band (round 4): "All day" sits in the time column, the
    // title on the event-title line, an X on the right margin.
    var top = y;
    if (allday.length) {
      var bandRowH = uiTouchSize(env, 44, { min: 44, max: 68 });
      for (var a = 0; a < allday.length; a++) {
        ctx.setColor('#000000');
        ctx.setFont(FONT.small);
        ctx.fillText('All day', PAD, midTextY(ctx, top, bandRowH));
        ctx.setFont(FONT.body);
        var adX = bx + eventPad, closeW = uiPx(env, 28) + GAP * 2;
        ctx.fillText(truncateText(ctx, allday[a].title, W - PAD - closeW - adX), adX, midTextY(ctx, top, bandRowH));
        env.hitZone(PAD, top, W - PAD * 2 - closeW, bandRowH, 'edit_' + allday[a].id);
        drawRowClose(ctx, env, top, bandRowH, 'del_' + allday[a].id);
        top += bandRowH;
      }
      ctx.setColor('#000000');
      top = drawRule(ctx, env, top + Math.floor(GAP / 2)) + GAP;
    }

    var addH = uiTouchSize(env, 56, { min: 56, max: 82 });
    var areaTop = top, areaBottom = H - addH - GAP, viewH = areaBottom - areaTop;
    var hourH = uiSize(56, env, { min: 56, max: 88 });
    var fullH = 24 * hourH;
    var maxScroll = Math.max(0, fullH - viewH);

    // Default scroll: today -> ~1h before now; else first event; else 8:00.
    if (st.dayScrollPx == null) {
      var sh = 8;
      if (isToday) sh = Math.max(0, now.getHours() - 1);
      else if (timed.length) sh = Math.max(0, new Date(timed[0].start).getHours() - 1);
      st.dayScrollPx = Math.min(maxScroll, sh * hourH);
    }

    // E-ink paged scroll: swipe up/down (or Arrow Up/Down) jumps HALF a screen
    // at a time — one clean refresh per page, no continuous drag smear.
    var halfPage = Math.floor(viewH / 2);
    // Only render can measure the page, so publish the step for onInput.
    env.cache('_calDayScroll', { halfPage: halfPage, maxScroll: maxScroll });
    if (st.dayScrollPx < 0) st.dayScrollPx = 0;
    if (st.dayScrollPx > maxScroll) st.dayScrollPx = maxScroll;
    var scroll = st.dayScrollPx;

    ctx.clip(0, areaTop, W, viewH);

    // Hour grid + labels.
    ctx.setLineWidth(1);
    for (var h = 0; h <= 24; h++) {
      var ly = areaTop + h * hourH - scroll;
      if (ly < areaTop - 1 || ly > areaBottom + 1) continue;
      ctx.setColor('#BBBBBB');
      ctx.drawLine(gutter, ly, W - PAD, ly);
      if (h < 24) {
        ctx.setColor('#000000'); ctx.setFont(FONT.small);
        var hl = clockUses24h(env) ? pad2(h) + ':00' : ((h % 12) || 12) + (h < 12 ? ' AM' : ' PM');
        ctx.fillText(hl, PAD, ly + uiSize(4, env, { min: 4, max: 8 }));
      }
    }

    // "Now" line.
    if (isToday) {
      var nowY = areaTop + (now.getHours() * 60 + now.getMinutes()) / 60 * hourH - scroll;
      if (nowY >= areaTop && nowY <= areaBottom) {
        ctx.setColor('#000000'); ctx.setLineWidth(RULE);
        ctx.drawLine(gutter, nowY, W - PAD, nowY);
        ctx.fillCircle(gutter, nowY, uiSize(4, env, { min: 4, max: 6 }));
      }
    }

    // Event blocks: square black blocks (round 4), bold white titles.
    for (var e = 0; e < timed.length; e++) {
      var ev = timed[e], sd = new Date(ev.start);
      var startMin = sd.getHours() * 60 + sd.getMinutes();
      var durMin = (ev.end != null && ev.end > ev.start) ? (ev.end - ev.start) / 60000 : 60;
      var ey = areaTop + startMin / 60 * hourH - scroll;
      var eh = Math.max(uiSize(26, env, { min: 26, max: 42 }), durMin / 60 * hourH - 3);
      if (ey + eh < areaTop || ey > areaBottom) continue;
      ctx.setColor('#000000'); ctx.fillRect(bx, ey, bw, eh);
      ctx.clip(bx, ey, bw, eh);
      ctx.setColor('#FFFFFF'); ctx.setFont(FONT.body);
      var bodyM = ctx.measureText('Mg');
      ctx.setFont(FONT.small);
      var smallM = ctx.measureText('Mg');
      var textGap = Math.floor(GAP / 2);
      var twoLineH = bodyM.height + smallM.height + textGap;
      var canShowTime = eh >= twoLineH + eventPad;
      ctx.setFont(canShowTime || eh >= bodyM.height + 4 ? FONT.body : FONT.small, 'bold');
      var titleM = ctx.measureText('Mg');
      var et = truncateText(ctx, ev.title, bw - eventPad * 2);
      var titleY = canShowTime
        ? ey + Math.max(2, Math.floor(eventPad * 0.45))
        : ey + Math.floor((eh - titleM.height) / 2);
      ctx.fillText(et, bx + eventPad, titleY);
      if (canShowTime) {
        ctx.setFont(FONT.small);
        var ed = new Date(ev.end || ev.start);
        var rng = truncateText(ctx, formatClockTime(env, sd) + '-' + formatClockTime(env, ed), bw - eventPad * 2);
        ctx.fillText(rng, bx + eventPad, titleY + bodyM.height + textGap);
      }
      ctx.clip(0, areaTop, W, viewH);
      env.hitZone(bx, Math.max(areaTop, ey), bw, Math.min(eh, areaBottom - ey), 'edit_' + ev.id);
    }
    ctx.unclip();

    drawAddEvent(ctx, env, PAD, H - addH, W - PAD * 2, addH);
  },

  // Week view: 7 stacked day sections (header + events), scrollable. Tapping
  // a day's "+" adds an event on that day; tapping an event edits it.
  _renderWeek: function(ctx, env, y, now) {
    var W = env.w, H = env.h, st = env.state;
    if (drawPermGate(ctx, env, y)) return;

    var sel = new Date(st.viewYear, st.viewMonth, st.selectedDay);
    var ws = new Date(st.viewYear, st.viewMonth, st.selectedDay - sel.getDay());
    var todayKey = localKey(now.getFullYear(), now.getMonth(), now.getDate());

    // Week strip: 7 columns with metric-based vertical spacing. Keep the
    // tappable columns tall, but keep date markers compact so adjacent days do
    // not visually crowd each other on the narrow phone screen.
    var weekCols = layoutX(PAD, W - PAD * 2).cols(7);
    ctx.setFont(FONT.small);
    var dowM = ctx.measureText('Wed');
    ctx.setFont(FONT.body);
    var maxDateW = 0, maxDateH = 0;
    for (var wc = 0; wc < 7; wc++) {
      var wd = new Date(ws.getFullYear(), ws.getMonth(), ws.getDate() + wc);
      var wdm = ctx.measureText('' + wd.getDate());
      if (wdm.width > maxDateW) maxDateW = wdm.width;
      if (wdm.height > maxDateH) maxDateH = wdm.height;
    }
    var markerPad = uiSize(5, env, { min: 5, max: 8 });
    var maxMarkerR = Math.max(8, Math.floor(weekCols[0].w / 2) - uiSize(8, env, { min: 8, max: 12 }));
    var markerR = Math.min(maxMarkerR, Math.max(
      Math.ceil(maxDateW / 2) + markerPad,
      Math.ceil(maxDateH / 2) + markerPad
    ));
    var dotR = uiSize(3, env, { min: 3, max: 5 });
    var rowGap = uiSize(9, env, { min: 9, max: 14 });
    var dotGap = uiSize(8, env, { min: 8, max: 12 });
    var bottomPad = uiSize(12, env, { min: 12, max: 18 });
    var labelY = y;
    var markerCy = labelY + dowM.height + rowGap + markerR;
    var dotY = markerCy + markerR + dotGap;
    var stripH = Math.max(
      uiTouchSize(env, 82, { min: 82, max: 118 }),
      dotY - y + dotR + bottomPad
    );
    for (var c = 0; c < 7; c++) {
      var dd = new Date(ws.getFullYear(), ws.getMonth(), ws.getDate() + c);
      var cx = weekCols[c].x, colW = weekCols[c].w, mid = cx + colW / 2;
      var dk = localKey(dd.getFullYear(), dd.getMonth(), dd.getDate());
      var isTod = dk === todayKey;
      var isSel = dd.getFullYear() === st.viewYear && dd.getMonth() === st.viewMonth && dd.getDate() === st.selectedDay;
      ctx.setColor('#000000'); ctx.setFont(FONT.small);
      var dayLabel = DOW3[c];
      var lm = ctx.measureText(dayLabel);
      ctx.fillText(dayLabel, mid - lm.width / 2, labelY);
      if (isTod) { ctx.setColor('#000000'); ctx.fillCircle(mid, markerCy, markerR); }
      else if (isSel) { ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.drawCircle(mid, markerCy, markerR); }
      ctx.setColor(isTod ? '#FFFFFF' : '#000000'); ctx.setFont(FONT.body);
      var nm = ctx.measureText('' + dd.getDate());
      ctx.fillText('' + dd.getDate(), mid - nm.width / 2, markerCy - Math.floor(nm.height / 2));
      if ((_events[dk] || []).length) {
        ctx.setColor('#000000');
        ctx.fillCircle(mid, dotY, dotR);
      }
      // Tap a strip day to select it; the agenda below follows. (Tap the same
      // day in Month, or use the Day tab, to open the full hourly timeline.)
      env.hitZone(cx, y, colW, stripH, 'wkday_' + c);
    }
    ctx.setColor('#000000'); ctx.setLineWidth(RULE);
    ctx.drawLine(PAD, y + stripH, W - PAD, y + stripH);
    y = y + stripH + GAP;

    // Selected-day agenda below the strip (swipe L/R changes the week).
    var selEvents = eventsOn(st.viewYear, st.viewMonth, st.selectedDay);
    var selDate = new Date(st.viewYear, st.viewMonth, st.selectedDay);
    ctx.setColor('#000000'); ctx.setFont(FONT.section);
    var hdr = DOW_FULL[selDate.getDay()] + ', ' + MON3[st.viewMonth] + ' ' + st.selectedDay;
    ctx.fillText(hdr, PAD, y);
    if (selEvents.length) {
      ctx.setFont(FONT.small);
      var cnt = selEvents.length + (selEvents.length === 1 ? ' event' : ' events');
      var cm = ctx.measureText(cnt);
      ctx.fillText(cnt, W - PAD - cm.width, y + 4);
    }
    y += FONT.section + GAP;

    var addH = uiTouchSize(env, 56, { min: 56, max: 82 });
    var listBottom = H - addH - GAP;
    if (selEvents.length === 0) {
      ctx.setFont(FONT.small); ctx.setColor('#000000');
      ctx.fillText(_syncing ? 'Loading...' : 'No events', PAD, y);
    } else {
      pagedAgenda(ctx, env, selEvents, y, listBottom, 'weekAgendaScroll');
    }

    drawAddEvent(ctx, env, PAD, H - addH, W - PAD * 2, addH);
  },

  // Drive re-renders while async work is pending; idle otherwise (e-ink).
  _tickTimers: function(env) {
    if (_syncing) env.timer(50);
    else if (_permState !== 'granted' && !calProvider.storeManaged(env)) env.timer(500);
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

    var rowH = 0;
    var availH = H - ly.y - PAD;
    ctx.setFont(FONT.small);
    var dateH = ctx.measureText('Mg').height;
    ctx.setFont(FONT.body);
    var bodyH = ctx.measureText('Mg').height;
    rowH = Math.max(dateH + bodyH + GAP + uiSize(8, env, { min: 8, max: 12 }), uiTouchSize(env, 44, { min: 44, max: 68 }));
    var maxRows = Math.max(1, Math.floor(availH / rowH));
    _upcoming = upcoming.map(function(u) { return u.ev; });

    for (var i = 0; i < upcoming.length && i < maxRows; i++) {
      var u = upcoming[i];
      var iy = ly.y + i * rowH;
      var row = layoutY(iy + 3);

      var parts = u.key.split('-');
      var dd = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
      var label;
      var dayDelta = Math.floor((dd - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      if (dayDelta === 0) label = 'Today';
      else if (dayDelta === 1) label = 'Tmrw';
      else label = dayNames[dd.getDay()] + ' ' + dd.getDate();

      var tl = timeLabel(env, u.ev);
      var text = (tl ? tl + ' ' : '') + u.ev.title;

      ctx.setFont(FONT.small);
      row.text(ctx, label, { x: PAD });
      row.gap(2);
      ctx.setFont(FONT.body);
      var trunc = truncateText(ctx, text, W - PAD * 2);
      row.text(ctx, trunc, { x: PAD });
      env.hitZone(0, iy, W, rowH, 'up_' + i);
    }

    if (upcoming.length > maxRows) {
      ctx.setFont(FONT.small);
      var more = '+ ' + (upcoming.length - maxRows) + ' more';
      var mm = ctx.measureText(more);
      ctx.fillText(more, W - PAD - mm.width, ly.y + maxRows * rowH + GAP);
    }
  },

  destroy(env) {
    _generation++; _syncing = false;
    env.cancelTimers();
    if (_observer != null && _observer >= 0) {
      calProvider.unobserve(env, _observer);
    }
    _observer = null;  // re-register on next open
  }
};

// Per-frame bookkeeping in tree mode (layout()); render() keeps its own copy
// for the immediate path.
function calFrame(env, self) {
  if (calProvider.storeManaged(env)) {
    var revision = calProvider.revision(env);
    if (revision !== _storeRevision) {
      _storeRevision = revision; _cals = []; _calsLoaded = false; _writeCal = null; reloadCurrent(env);
    }
  }
  var st = env.state;
  if (!st.viewMode) st.viewMode = 'month';
  // Reload after the compose widget reported a write.
  if (env.cacheShared('calDirty')) {
    env.cacheShared('calDirty', null);
    reloadCurrent(env);
  }
  if (layersAnimate(env)) {
    // Both neighbours are drawn ahead, so fetch their events as well.
    ensureSync(env, self._range(env, viewAt(st, st.viewMode, -1)).start,
               self._range(env, viewAt(st, st.viewMode, 1)).end);
  } else {
    var range = self._range(env);
    ensureSync(env, range.start, range.end);
  }
  self._tickTimers(env);
}

// A retained card in widget coordinates: white under the old draw code (so
// text blends onto paper exactly as it did in the frame), its hit zones kept.
function calCard(key, x, y, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true, deps: deps,
    transition: _UI_CUT,
    draw: function(c) {
      c.setColor('#FFFFFF');
      c.fillRect(x, y, w, h);
      c.setColor('#000000');
      draw(c);
    }
  }).enter({ opacity: 1, scale: 1 });
}

// Page indices are absolute (months since year 0, days / weeks since 1970),
// so the pager just needs a count above any of them.
var CAL_PAGES = 100000000;

function calTree(env, self) {
  var st = env.state, W = env.w, H = env.h;
  var mode = st.viewMode || 'month';
  var now = env.system.time;
  var range = self._range(env);
  var hopts = { action: { label: 'Today', id: 'cal_today' } };
  var kids = [ui.header(env, range.title, hopts)];
  var y = uiHeaderSlots(env, range.title, hopts).top;

  // Nav band: prev/next chevrons flanking the Day|Week|Month control.
  var bandH = uiTouchSize(env, 48, { min: 48, max: 72 });
  var chev = uiTouchSize(env, 44, { min: 44, max: 64 });
  var navY = y;
  y += bandH + GAP * 2;
  kids.push(calCard('nav', 0, navY, W, y - navY, [mode, W, navY, bandH, chev], function(ctx) {
    var navCols = layoutX(PAD, W - PAD * 2).split([chev, -1, chev], GAP);
    drawIconButton(ctx, env, 'chevron_left', navCols[0].x, navY, navCols[0].w, bandH, 'cal_prev', { ghost: true });
    drawIconButton(ctx, env, 'chevron_right', navCols[2].x, navY, navCols[2].w, bandH, 'cal_next', { ghost: true });
    var segModes = ['day', 'week', 'month'];
    drawSegmented(ctx, env, ['Day', 'Week', 'Month'], navCols[1].x, navY, navCols[1].w, bandH,
      segModes.indexOf(mode), ['vm_day', 'vm_week', 'vm_month']);
  }));

  // Page content.
  var top = y, bandHgt = H - y;
  env.cache('_calBand', { y: top, h: bandHgt });
  // What a page shows besides its date: the loaded events, the access and
  // sync state, today, the clock format, the scroll offsets.
  var base = [mode, W, H, top, _loadSeq, _permState, _syncing, _syncError,
              _calsLoaded, !!_writeCal, localKey(now.getFullYear(), now.getMonth(), now.getDate()),
              clockUses24h(env)];
  if (mode === 'day') base.push(st.dayScrollPx, Math.floor(now.getTime() / 60000));
  if (mode === 'week') base.push(st.weekAgendaScroll);
  var cur = pageIdx(st, mode);
  st.calPage = cur;
  var draw = function(ctx) {
    if (mode === 'day') self._renderDay(ctx, env, top, now);
    else if (mode === 'week') self._renderWeek(ctx, env, top, now);
    else self._renderMonth(ctx, env, top, now);
  };
  kids.push(ui.pager(env, {
    key: 'cal_' + mode, stateKey: 'calPage', count: CAL_PAGES, keys: false,
    x: 0, y: top, w: W, h: bandHgt, prewarm: layersAnimate(env)
  }, function(i) {
    var v = i === cur ? st : viewAt(st, mode, i - cur);
    return calCard('page', 0, top, W, bandHgt, base.concat([v.viewYear, v.viewMonth, v.selectedDay]), function(ctx) {
      // A drawn-ahead neighbour must not move the real view (withView).
      if (i === cur) draw(ctx);
      else withView(env, v, function() { draw(ctx); });
    });
  }));
  return ui.zstack({ key: 'calendar' }, kids);
}
