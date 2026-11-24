// Event compose / edit — its own navigable widget.
//
// The calendar app pushes this via env.navigate('app.eventedit@full()') after
// publishing a payload to cacheShared('calCompose'):
//   { mode:'new'|'edit', date:{y,m,d}, calId?, eventId?, title?,
//     allDay?, start?, end? }
// On save/cancel it sets cacheShared('calDirty', true) and env.back()s; the
// calendar reloads when it sees that flag. Writes go through the shared
// data/providers/calendar provider.

var calProvider = require('./calendar');

var _cals = [];           // module cache (process-lifetime)
var _loading = false;
var _err = null;
var _deviceTz = null;
var _saving = false;
var _generation = 0;

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function writableCals() { return _cals.filter(function(c) { return c.writable; }); }
function calById(id) {
  for (var i = 0; i < _cals.length; i++) if (_cals[i].id === id) return _cals[i];
  return null;
}
function durLabel(min) {
  var h = Math.floor(min / 60), m = min % 60;
  if (h && m) return h + 'h ' + m + 'm';
  if (h) return h + 'h';
  return m + 'm';
}

// Snapshot the calCompose payload into editable state. Runs from init() and
// again from render() whenever a newer payload (_token) arrives, so re-opening
// the editor for a different event doesn't show the previous one's data.
function seedFromPayload(env) {
  _generation++; _saving = false; _loading = false; _err = null;
  var p = env.cacheShared('calCompose') || {};
  var st = env.state;
  var now = env.system.time;
  st.mode = p.mode === 'edit' ? 'edit' : 'new';
  st.eventId = (p.eventId != null) ? p.eventId : null;
  st.y = p.date ? p.date.y : now.getFullYear();
  st.m = p.date ? p.date.m : now.getMonth();
  st.d = p.date ? p.date.d : now.getDate();
  st.title = p.title || '';
  st.calId = (p.calId != null) ? p.calId : null;

  if (st.mode === 'edit' && p.start != null) {
    st.composeMode = p.allDay ? 'allday' : 'timed';
    var sd = new Date(p.start);
    st.hour = sd.getHours();
    st.min = Math.round(sd.getMinutes() / 15) * 15 % 60;
    st.durMin = (p.end != null && p.end > p.start)
      ? Math.max(15, Math.round((p.end - p.start) / 60000)) : 60;
  } else {
    st.composeMode = 'timed';
    st.hour = 9; st.min = 0; st.durMin = 60;
  }
  st.calIdx = 0;
  st.titleFocus = null;
  st._seedTok = p._token;
  _cals = [];  // re-fetch fresh each open (cheap, keeps writable list current)
}

function loadCals(env) {
  if (_loading || _cals.length || _err) return;
  _loading = true; _err = null;
  var generation = _generation;
  Promise.resolve().then(function() { return calProvider.listCalendars(env); }).then(function(c) {
    if (generation !== _generation) return;
    _cals = c; _loading = false; if (env.timer) env.timer(50);
  })['catch'](function(e) {
    if (generation !== _generation) return;
    _err = String(e); _loading = false; if (env.timer) env.timer(50);
  });
  if (calProvider.storeManaged(env) || !_deviceTz) calProvider.deviceTimezone(env, function(tz) { _deviceTz = tz; });
}

// label on the left, icon buttons + stable value box on the right.
// Round 4: plain 2px keys at a natural size (h, never stretched), the value
// box the same 2px edge with the value in bold.
function drawStepper(ctx, env, label, valueText, x, y, w, h, idMinus, idPlus) {
  var btn = h;
  var gap = GAP;
  var valueW = uiSize(168, env, { min: 140, max: 210 });
  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  var lm = ctx.measureText(label);
  var minControlX = x + lm.width + gap * 2;
  var controlW = btn * 2 + valueW + gap * 2;
  var controlX = x + w - controlW;
  if (controlX < minControlX) {
    valueW = Math.max(uiSize(116, env, { min: 104, max: 140 }), x + w - minControlX - btn * 2 - gap * 2);
    controlW = btn * 2 + valueW + gap * 2;
    controlX = x + w - controlW;
  }
  ctx.fillText(label, x, y + Math.floor((btn - lm.height) / 2));

  var minusX = controlX;
  var valueX = minusX + btn + gap;
  var plusX = valueX + valueW + gap;
  var icon = function(name) {
    return function(x0, y0, w0, h0) {
      var m = Math.floor(w0 * 0.28);
      drawIcon(ctx, name, x0 + m, y0 + m, w0 - m * 2, h0 - m * 2);
    };
  };
  drawKey(ctx, env, null, minusX, y, btn, btn, idMinus, { draw: icon('minus') });
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokeRect(valueX, y, valueW, btn);
  ctx.setLineWidth(1);
  ctx.setFont(FONT.body, 'bold');
  ctx.setColor('#000000');
  var vm = ctx.measureText(valueText);
  ctx.fillText(valueText, valueX + Math.floor((valueW - vm.width) / 2), midTextY(ctx, y, btn));
  drawKey(ctx, env, null, plusX, y, btn, btn, idPlus, { draw: icon('plus') });
  return btn;
}

function finish(env) {
  env.cacheShared('calDirty', true);
  env.hideKeyboard();
  env.back();
}

function save(env) {
  var st = env.state;
  if (!st.title || _saving) return;
  var allDay = st.composeMode === 'allday';
  var ev = { title: st.title, allDay: allDay };
  if (allDay) {
    var s = Date.UTC(st.y, st.m, st.d);
    ev.start = s; ev.end = s + 86400000;
  } else {
    var ts = new Date(st.y, st.m, st.d, st.hour, st.min, 0, 0).getTime();
    ev.start = ts; ev.end = ts + st.durMin * 60000;
  }

  var p;
  if (st.mode === 'edit') {
    ev.id = st.eventId;
    var ec = calById(st.calId);
    ev.tz = (ec && ec.tz) || _deviceTz;
    p = function() { return calProvider.updateEvent(env, ev); };
  } else {
    var wc = writableCals();
    if (!wc.length) return;
    var cal = wc[clamp(st.calIdx, 0, wc.length - 1)];
    ev.calId = cal.id;
    ev.tz = cal.tz || _deviceTz;
    env.cacheShared('calLastCalId', cal.id);
    p = function() { return calProvider.addEvent(env, ev); };
  }
  _saving = true; _err = null;
  var generation = _generation;
  Promise.resolve().then(p).then(function() {
    if (generation !== _generation) return;
    _saving = false; finish(env);
  })['catch'](function(e) {
    if (generation !== _generation) return;
    _saving = false; _err = String(e); if (env.timer) env.timer(50);
  });
}

module.exports = {
  name: 'app.eventedit',
  params: {},

  init(env) { seedFromPayload(env); },

  // ALL input lives here; render() is draw-only. Back has to be, because
  // blurring the title field must NOT also pop the screen and a claim only
  // counts when onInput returns it (this used to sit in render, where the
  // return value is ignored, so leaving the field left the editor). The
  // steppers followed: render re-runs on the load timer, and a stepper tap
  // still sitting on env.input was applied again on every one of those frames.
  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      var st = env.state;
      // `true` means repaint, never handled, so an unclaimed Back still pops.
      if (backPressed(env)) {
        if (st.titleFocus) { st.titleFocus = null; env.hideKeyboard(); return claimed(); }
        return true;   // unclaimed: the runtime pops
      }

      // The title field is drawn `managed`; its input half runs here.
      fieldInput(env, st, 'title', {
        id: 'title_input', focusKey: 'titleFocus', focusValue: 'title'
      });

      var hit = env.input.hit;
      if (hit === 'mode_allday') st.composeMode = 'allday';
      if (hit === 'mode_timed') st.composeMode = 'timed';

      if (st.composeMode === 'timed') {
        if (hit === 'hr_minus') st.hour = (st.hour + 23) % 24;
        if (hit === 'hr_plus') st.hour = (st.hour + 1) % 24;
        if (hit === 'min_minus') st.min = (st.min + 45) % 60;
        if (hit === 'min_plus') st.min = (st.min + 15) % 60;
        if (hit === 'dur_minus') st.durMin = clamp(st.durMin - 15, 15, 1440);
        if (hit === 'dur_plus') st.durMin = clamp(st.durMin + 15, 15, 1440);
      }

      var editing = st.mode === 'edit';
      var wc = writableCals();
      if (!editing && hit === 'cal_cycle' && wc.length) {
        st.calIdx = (clamp(st.calIdx, 0, wc.length - 1) + 1) % wc.length;
      }

      if (hit === 'retry_calendars') { _err = null; loadCals(env); return true; }
      if (hit === 'cancel') { env.hideKeyboard(); env.back(); return claimed(); }

      var cal = editing ? calById(st.calId)
                        : (wc.length ? wc[clamp(st.calIdx, 0, wc.length - 1)] : null);
      if ((hit === 'save' || env.input.key === 'Enter') && !!st.title && !!cal) save(env);

      return true;
    });
  },

  // Retained tree (uiTreeMode): header, the date + title field (its own
  // card: it changes on every keystroke) and the rest of the form. While the
  // title is focused on a host that draws its keyboard over the frame (Kindle)
  // the screen stays immediate: that keyboard would land under the layers.
  layout(env) {
    if (!uiTreeMode(env)) return null;
    editFrame(env);
    return editKbdOverlay(env) ? null : editTree(env);
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    var tree = uiTreeMode(env);
    if (!tree) editFrame(env);
    if (!tree || editKbdOverlay(env)) { uiPaintTree(ctx, env, editTree(env)); return; }
    // The field asserts the soft keyboard every frame while focused
    // (inputField does it while drawing; a kept card is not drawn every frame).
    if (env.state.titleFocus === 'title' && env.showKeyboard) env.showKeyboard('text');
  },

  destroy(env) { _generation++; _saving = false; _loading = false; env.cancelTimers(); }
};

// Per-frame bookkeeping, once a frame (layout() in tree mode, else render()).
function editFrame(env) {
  // This is a navigable singleton — env.back() doesn't destroy it and init()
  // only runs once, so re-seed when the calendar hands over a fresh payload
  // (new _token). Token-gated so it never clobbers the user's mid-edit typing.
  var pl = env.cacheShared('calCompose') || {};
  if (env.state._seedTok !== pl._token) seedFromPayload(env);
  loadCals(env);
  if (_loading || _saving) env.timer(50); else env.cancelTimers();
}

function editKbdOverlay(env) {
  var caps = env.capabilities;
  return !!(caps && caps.overlayKeyboard && env.state.titleFocus === 'title');
}

// A retained card in widget coordinates: white under the old draw code (so
// text blends onto paper exactly as it did in the frame), its hit zones kept.
function editCard(key, x, y, w, h, deps, draw) {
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

function editTree(env) {
  var W = env.w, H = env.h;
  var st = env.state;
  var editing = st.mode === 'edit';
  var wc = writableCals();
  // In edit mode, lock to the event's own calendar; in new mode, pick.
  var cal = editing ? calById(st.calId)
                    : (wc.length ? wc[clamp(st.calIdx, 0, wc.length - 1)] : null);
  var title = editing ? 'Edit event' : 'New event';
  var kids = [ui.header(env, title)];
  var y = uiHeaderSlots(env, title).top;
  var pressed = env.input.pressed;  // lint-render-input: allow

  var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  // Round 4: the date as a section label, fields and keys at their natural
  // height (tall screens keep them, the rest of the page stays white).
  var dateStr = months[st.m] + ' ' + st.d + ', ' + st.y;
  var fieldH = Math.max(uiPx(env, 56), uiMinTouchPx(env));
  var topY = y;
  y += FONT.label + GAP;   // sectionLabel
  var fieldY = y;
  y += fieldH;
  kids.push(editCard('title', 0, topY, W, y - topY, [dateStr, st.title, st.titleFocus, W, topY, fieldH,
      env.cache('_fieldSelection:title_input') || null, env.cache('_fieldCursor:title_input') || null, pressed],
    function(ctx) {
    sectionLabel(ctx, env, dateStr, topY);
    ctx.setFont(FONT.body);
    inputField(ctx, env, st, 'title', {
      id: 'title_input',
      focusKey: 'titleFocus',
      focusValue: 'title',
      x: PAD,
      y: fieldY,
      w: W - PAD * 2,
      h: fieldH,
      managed: true,
      placeholder: 'Event title'
    });
  }));
  y += GAP * 2;

  var formY = y;
  var calKey = cal ? [cal.id, cal.name, cal.account || ''] : null;
  kids.push(editCard('form', 0, formY, W, H - formY,
    [st.composeMode, formatClockTime(env, st.hour, st.min), st.min, st.durMin, editing, calKey, wc.length,
     !!st.title, _loading, _saving, _err, _cals.length, W, H, formY, fieldH, pressed], function(ctx) {
    var y = formY;
    var halfW = Math.floor((W - PAD * 2 - GAP) / 2);
    drawSegmented(ctx, env, ['All day', 'Timed'], PAD, y, W - PAD * 2, fieldH,
                  st.composeMode === 'allday' ? 0 : 1, ['mode_allday', 'mode_timed']);
    y += fieldH + GAP * 3;

    if (st.composeMode === 'timed') {
      var rowH = fieldH;
      var usedH = drawStepper(ctx, env, 'Start', formatClockTime(env, st.hour, st.min), PAD, y, W - PAD * 2, rowH, 'hr_minus', 'hr_plus');
      y += usedH + GAP * 2;
      usedH = drawStepper(ctx, env, 'Minute', pad2(st.min), PAD, y, W - PAD * 2, rowH, 'min_minus', 'min_plus');
      y += usedH + GAP * 2;
      usedH = drawStepper(ctx, env, 'Duration', durLabel(st.durMin), PAD, y, W - PAD * 2, rowH, 'dur_minus', 'dur_plus');
      y += usedH + GAP * 3;
    }

    y = sectionLabel(ctx, env, 'Calendar', y);
    var calLabel = cal ? (cal.name + (cal.account ? '  (' + cal.account + ')' : ''))
                       : (_loading ? 'Loading…' : 'No writable calendar');
    ctx.setFont(FONT.body);
    if (editing) {
      // Read-only: calendar moves aren't supported on edit.
      ctx.fillText(truncateText(ctx, calLabel, W - PAD * 2), PAD, midTextY(ctx, y, fieldH));
    } else {
      calLabel = truncateText(ctx, calLabel + (wc.length > 1 ? '   ⟳' : ''), W - PAD * 2 - GAP * 2);
      drawButton(ctx, env, calLabel, PAD, y, W - PAD * 2, fieldH, 'cal_cycle');
    }
    y += fieldH + GAP * 3;

    var canSave = !!st.title && !!cal && !_saving;
    drawButton(ctx, env, 'Cancel', PAD, y, halfW, fieldH, 'cancel', { size: FONT.body });
    drawButton(ctx, env, _saving ? 'Saving...' : 'Save', W - PAD - halfW, y, halfW, fieldH, 'save', { filled: canSave, size: FONT.body });
    // Mode, steppers, calendar cycle, Cancel and Save are handled in onInput.

    if (_err) {
      y += fieldH + GAP;
      ctx.setFont(FONT.small); ctx.setColor('#000000');
      ctx.fillText(truncateText(ctx, 'Error: ' + _err, W - PAD * 2), PAD, y);
      if (!_cals.length) drawButton(ctx, env, 'Retry', PAD, y + FONT.small + GAP, halfW, fieldH, 'retry_calendars');
    }
  }));
  return ui.zstack({ key: 'eventedit' }, kids);
}
