// Daily digest — what's left on today's calendar plus the open task list.
//
// This is the home screen's page-0 content (rendered embedded by
// app.home.launcher) and also stands alone as app.digest@full.
//
// Read-only by design. Calendar events come from the Android CalendarProvider
// through providers/calendar (same source as app.calendar); tasks are
// read out of app.todo's persisted state file. Neither is written here: the
// todo widget keeps its items in env.state, which the kernel writes back
// (debounced, lib/_runtime.js stateDirty/stateDue) whenever Todo changes it, so
// a write from this widget would be silently reverted by Todo's next save.
// Tapping a section opens the app that owns the data instead.

var calProvider = require('./calendar');

var TODO_STATE = VIBE_ROOT + '/state/app.todo@full().json';
var WINDOW_DAYS = 7;          // fetched span; today drives the list, the rest feeds "next up"

// Module-level cache: survives re-renders, dies on hot reload / restart, which
// is when a re-sync is wanted anyway. Mirrors app.calendar's sync pattern.
var _events = {};             // dateKey "YYYY-MM-DD" -> [ev]
var _cals = [];
var _syncing = false;
var _syncError = null;
var _permState = 'unknown';   // 'unknown' | 'granted' | 'denied'
var _permChecking = false;    // one JNI check in flight at a time
var _rangeStart = null;
var _rangeEnd = null;

var DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var DOW3 = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
              'July', 'August', 'September', 'October', 'November', 'December'];

// The tree is the full-screen view only: embedded (a modal, the home page)
// this app draws its compact view by hand, even when the parent would let a
// child reconcile its own tree (env.retained).
function fullTree(env) { return uiTreeMode(env) && !isEmbedded(env); }

function scheduleRerender(env) { if (env && env.timer) env.timer(50); }

// All-day events are stored at UTC midnight, timed ones are absolute — the
// same split app.calendar makes when bucketing by day.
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

// Event times follow Settings > Clock format (data/settings.json), like the
// home status bar above this list.
function timeLabel(ev, env) {
  if (ev.allDay) return 'all-day';
  var d = new Date(ev.start);
  var hh = d.getHours();
  if (env && readSharedSettings(env).clockFormat !== '24h') {
    return (hh % 12 || 12) + ':' + pad2(d.getMinutes()) + (hh < 12 ? ' AM' : ' PM');
  }
  return pad2(hh) + ':' + pad2(d.getMinutes());
}

function localKey(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function byStart(a, b) { return (a.start || 0) - (b.start || 0); }

function rangeCovers(start, end) {
  return _rangeStart != null && _rangeEnd != null && start >= _rangeStart && end <= _rangeEnd;
}

function loadRange(env, start, end) {
  if (_syncing) return;
  _syncing = true;
  _syncError = null;
  var calsP = _cals.length ? Promise.resolve(_cals) : calProvider.listCalendars(env);
  calsP.then(function(cals) {
    _cals = cals;
    return calProvider.listEvents(env, { start: start, end: end });
  }).then(function(list) {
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
    scheduleRerender(env);
  })['catch'](function(err) {
    _syncError = String(err);
    _syncing = false;
    env.log('digest: calendar load failed: ' + err);
    scheduleRerender(env);
  });
}

// Passive permission check only. Requesting READ_CALENDAR is app.calendar's
// job — the digest would otherwise pop a system dialog over the home screen on
// first boot, and the answer lands in the same provider either way.
function ensureSync(env, start, end) {
  if (_permState === 'granted') {
    if (!_syncing && !rangeCovers(start, end)) loadRange(env, start, end);
    return;
  }
  // Keep re-checking while denied: the grant happens over in app.calendar, and
  // Android never tells us about it, so a one-shot 'denied' would strand this
  // section on the grant prompt until the next hot reload.
  if (_permChecking) return;
  _permChecking = true;
  calProvider.checkAccess(env, function(granted) {
    _permChecking = false;
    var was = _permState;
    _permState = granted ? 'granted' : 'denied';
    if (granted) loadRange(env, start, end);
    else if (was !== 'denied') scheduleRerender(env);
  });
}

// Open tasks, newest first, re-read only when app.todo's state file changes.
function readTasks(env) {
  var st = env.fs.stat(TODO_STATE);
  var mtime = st ? st.mtime : 0;
  var cached = env.cache('digestTasks');
  if (cached && cached.mtime === mtime) return cached.items;

  var items = [];
  if (mtime) {
    var raw = env.fs.readAbs(TODO_STATE);
    try {
      var list = (JSON.parse(raw || '{}') || {}).items || [];
      for (var i = 0; i < list.length; i++) {
        if (list[i] && !list[i].done) {
          items.push({ id: list[i].id, text: list[i].text || '', created: list[i].created || 0 });
        }
      }
      // Newest first, the order app.todo itself lists open items in.
      items.sort(function(a, b) { return b.created - a.created; });
    } catch (e) {
      env.log('digest: todo state unreadable: ' + e);
    }
  }
  env.cache('digestTasks', { mtime: mtime, items: items });
  return items;
}

// Today's events split into what is still ahead and what already ended.
function todayAgenda(env, now) {
  var key = localKey(now);
  var all = (_events[key] || []).slice().sort(byStart);
  var nowMs = now.getTime ? now.getTime() : Date.now();
  var left = [];
  for (var i = 0; i < all.length; i++) {
    var ev = all[i];
    var end = ev.end != null ? ev.end : ev.start;
    if (ev.allDay || end > nowMs) left.push(ev);
  }
  return { all: all, left: left };
}

// First event after today, for the "nothing left today" line.
function nextUp(env, now) {
  var todayK = localKey(now);
  var keys = [];
  for (var k in _events) if (k > todayK) keys.push(k);
  keys.sort();
  for (var i = 0; i < keys.length; i++) {
    var list = (_events[keys[i]] || []).slice().sort(byStart);
    if (list.length) {
      var parts = keys[i].split('-');
      var d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
      var delta = Math.round((d - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      var when = delta === 1 ? 'Tomorrow' : DOW3[d.getDay()];
      var tl = timeLabel(list[0], env);
      return when + ' ' + (tl === 'all-day' ? '' : tl + ' ') + list[0].title;
    }
  }
  return null;
}

// Section header (round 4): a bold caps label on the left, a plain caption
// count on the right, then a rule. Returns the y below the rule.
function sectionHead(ctx, env, title, right, y) {
  y = sectionLabel(ctx, env, title, y, { right: right || null });
  y = drawRule(ctx, env, y);
  return y + GAP;
}

function headHeight() { return FONT.label + GAP + RULE + GAP; }

function drawNote(ctx, env, text, y) {
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.body);
  ctx.fillText(truncateText(ctx, text, env.w - PAD * 2), PAD, y);
  return ctx.measureText('Mg').height;
}

function drawMore(ctx, env, n, y) {
  ctx.setFont(FONT.small);
  var more = '+ ' + n + ' more';
  var m = ctx.measureText(more);
  ctx.fillText(more, env.w - PAD - m.width, y);
  return m.height;
}

module.exports = {
  name: 'app.digest',
  params: {},


  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    // Embedded: the host (home launcher) owns the nav-top onInput and acts on
    // the dg_* zones this widget registers.
    if (isEmbedded(env)) return false;
    if (handleBack(env)) return true;

    var hit = (env.input || {}).hit;
    if (hit === 'dg_cal') { env.navigate('app.calendar@full()'); return claimed(); }
    if (hit === 'dg_todo') { env.navigate('app.todo@full()'); return claimed(); }
    return false;
  },

  // Retained tree (uiTreeMode, full screen only): the header plus one card
  // for the date and both sections. Embedded on the home screen the widget
  // stays immediate (uiTreeMode is false there).
  layout(env) {
    if (!fullTree(env)) return null;
    digestFrame(env);
    return digestTree(env, this);
  },

  render(ctx, env) {
    if (fullTree(env)) { ctx.clear(THEME.bg); return; }
    var compact = isEmbedded(env);
    digestFrame(env);
    if (!compact) { ctx.clear(THEME.bg); uiPaintTree(ctx, env, digestTree(env, this)); return; }
    ctx.setColor(THEME.ink);
    this._drawBody(ctx, env, digestNow(env), 0, env.h);
  },

  // Today + Tasks from y down to bottom (the date line, when shown, is above).
  _drawBody: function(ctx, env, now, y, bottom) {
    var W = env.w;
    var agenda = todayAgenda(env, now);
    var tasks = readTasks(env);

    // ── Split the remaining height between the two sections ──
    var rowH = uiTouchSize(env, 46, { min: 44, max: 68 });
    var heads = headHeight() * 2 + GAP * 2;
    var totalRows = Math.max(0, Math.floor((bottom - y - heads) / rowH));
    var evWant = Math.max(1, agenda.left.length);
    var taskWant = Math.max(1, tasks.length);
    // Halve, then hand each section whatever the other one did not need.
    ctx.setFont(FONT.small);
    var moreH = ctx.measureText('Mg').height;
    var evRows, taskRows;
    // Overflow captions consume height too. Rebalance until complete rows
    // AND their captions fit, including a compact home dashboard slot.
    do {
      evRows = Math.min(evWant, Math.ceil(totalRows / 2));
      taskRows = Math.min(taskWant, totalRows - evRows);
      evRows = Math.min(evWant, totalRows - taskRows);
      var used = (evRows + taskRows) * rowH +
        (agenda.left.length > evRows ? moreH : 0) +
        (tasks.length > taskRows ? moreH : 0);
      if (used <= bottom - y - heads || totalRows === 0) break;
      totalRows--;
    } while (true);

    // ── Today ──
    var passed = agenda.all.length - agenda.left.length;
    var count = agenda.left.length
      ? (passed ? agenda.left.length + ' of ' + agenda.all.length + ' left'
                : agenda.all.length + (agenda.all.length === 1 ? ' event' : ' events'))
      : '';
    var evTop = y;
    y = sectionHead(ctx, env, 'Today', count, y);
    y = this._drawEvents(ctx, env, agenda, now, y, evRows, rowH);
    env.hitZone(0, evTop, W, y - evTop, 'dg_cal');

    y += GAP * 2;

    // ── Tasks ──
    var taskTop = y;
    y = sectionHead(ctx, env, 'Tasks', tasks.length ? tasks.length + ' open' : '', y);
    y = this._drawTasks(ctx, env, tasks, y, taskRows, rowH);
    env.hitZone(0, taskTop, W, Math.max(rowH, y - taskTop), 'dg_todo');
  },

  _drawEvents: function(ctx, env, agenda, now, y, maxRows, rowH) {
    if (!hasJni(env, 'calendarProvider')) return y + drawNote(ctx, env, 'No events today', y);
    if (_permState === 'denied') return y + drawNote(ctx, env, 'Tap to open Calendar and grant access.', y);
    if (_permState === 'unknown' || (_syncing && !agenda.all.length)) {
      return y + drawNote(ctx, env, 'Loading...', y);
    }
    if (_syncError && !agenda.all.length) return y + drawNote(ctx, env, 'Calendar unavailable.', y);

    if (!agenda.left.length) {
      var msg = agenda.all.length ? 'Nothing left today.' : 'Nothing scheduled today.';
      var h = drawNote(ctx, env, msg, y);
      var next = nextUp(env, now);
      if (next) {
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, 'Next: ' + next, env.w - PAD * 2), PAD, y + h + Math.floor(GAP / 2));
        h += Math.floor(GAP / 2) + ctx.measureText('Mg').height;
      }
      return y + h;
    }

    var W = env.w;
    ctx.setFont(FONT.body);
    var widest = readSharedSettings(env).clockFormat === '24h' ? '00:00' : '12:00 PM';
    var timeW = Math.max(ctx.measureText('all-day').width, ctx.measureText(widest).width) + GAP;
    var textH = ctx.measureText('Mg').height;
    var shown = Math.min(agenda.left.length, maxRows);

    for (var i = 0; i < shown; i++) {
      var ev = agenda.left[i];
      var iy = y + i * rowH;
      var ty = iy + Math.floor((rowH - textH) / 2);
      ctx.setColor(THEME.ink);
      if (ev.allDay) {
        // Round 4: an all-day event is just its title, with "All day" as a
        // plain caption on the right margin.
        ctx.setFont(FONT.small);
        var cap = 'All day', capW = ctx.measureText(cap).width;
        ctx.fillText(cap, W - PAD - capW, iy + Math.floor((rowH - textHeight(ctx)) / 2));
        ctx.setFont(FONT.body);
        ctx.fillText(truncateText(ctx, ev.title, W - PAD * 2 - capW - GAP * 2), PAD, ty);
        continue;
      }
      ctx.setFont(FONT.body);
      ctx.fillText(timeLabel(ev, env), PAD, ty);
      ctx.fillText(truncateText(ctx, ev.title, W - PAD * 2 - timeW), PAD + timeW, ty);
    }
    y += shown * rowH;
    if (agenda.left.length > shown) {
      y += drawMore(ctx, env, agenda.left.length - shown, y);
    }
    return y;
  },

  _drawTasks: function(ctx, env, tasks, y, maxRows, rowH) {
    if (!tasks.length) return y + drawNote(ctx, env, 'Nothing to do. Add one in Todo.', y);

    var W = env.w;
    var box = uiSize(20, env, { min: 18, max: 30 });
    ctx.setFont(FONT.body);
    var textH = ctx.measureText('Mg').height;
    var shown = Math.min(tasks.length, maxRows);

    for (var i = 0; i < shown; i++) {
      var iy = y + i * rowH;
      var ty = iy + Math.floor((rowH - textH) / 2);
      ctx.setColor(THEME.ink);
      // Round 4: the box is centred on the text line, not the row.
      drawCheckbox(ctx, env, PAD, ty + Math.floor((textH - box) / 2), box, false);
      ctx.setFont(FONT.body);
      var tx = PAD + box + GAP + Math.floor(GAP / 2);
      ctx.fillText(truncateText(ctx, tasks[i].text, W - tx - PAD), tx, ty);
    }
    y += shown * rowH;
    if (tasks.length > shown) {
      y += drawMore(ctx, env, tasks.length - shown, y);
    }
    return y;
  },

  destroy(env) { env.cancelTimers(); }
};

function digestNow(env) { return env.system && env.system.time ? env.system.time : new Date(); }

// Per-frame bookkeeping, once a frame (layout() in tree mode, else render()).
function digestFrame(env) {
  var now = digestNow(env);
  if (hasJni(env, 'calendarProvider')) {
    var dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    ensureSync(env, dayStart, dayStart + WINDOW_DAYS * 86400000);
  }
  // A sync in flight is the only thing that needs its own pulse; the home
  // screen drives repaints otherwise. Embedded, never cancel: the runner has
  // one timer slot, and cancelling it from the launcher's page kills the
  // launcher's clock and a focused prompt's caret blink on the same frame.
  if (_syncing || _permState === 'unknown') env.timer(500);
  else if (!isEmbedded(env)) env.cancelTimers();
}

function digestTree(env, self) {
  var W = env.w, H = env.h;
  var now = digestNow(env);
  var kids = [ui.header(env, 'Daily Digest')];
  var top = uiHeaderSlots(env, 'Daily Digest').top;
  var bottom = H - PAD;
  var agenda = todayAgenda(env, now);
  var evKey = function(ev) { return [ev.id, ev.title, ev.start, ev.end, !!ev.allDay]; };
  var deps = [
    W, H, top, localKey(now), agenda.all.map(evKey), agenda.left.length,
    agenda.left.length ? null : nextUp(env, now),
    readTasks(env), readSharedSettings(env).clockFormat || null,
    hasJni(env, 'calendarProvider'), _permState, _syncing, !!_syncError
  ];
  kids.push(ui.canvas({
    key: 'body', x: 0, y: top, w: W, h: H - top, origin: 'widget', zones: true, deps: deps,
    transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor(THEME.bg);
      ctx.fillRect(0, top, W, H - top);
      ctx.setColor(THEME.ink);
      var y = top;
      // Full screen owns the date line; on the home screen the status strip
      // above already carries the date, so it would just be printed twice.
      ctx.setFont(FONT.title);
      y += GAP;
      ctx.fillText(DOW[now.getDay()] + ', ' + MONTHS[now.getMonth()] + ' ' + now.getDate(), PAD, y);
      y += FONT.title + GAP * 2;
      self._drawBody(ctx, env, now, y, bottom);
    }
  }).enter({ opacity: 1, scale: 1 }));
  return ui.zstack({ key: 'digest' }, kids);
}
