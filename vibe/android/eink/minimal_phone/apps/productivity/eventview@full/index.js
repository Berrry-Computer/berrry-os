// Event details — read-only view of one calendar event.
//
// The calendar app opens this on an event tap (rows truncate long titles and
// never show location or notes). Payload in cacheShared('calView'):
//   { _token, id, calId, title, start, end, allDay, location, desc,
//     calName, writable }
// Everything wraps; when it doesn't fit, it pages (swipe, arrows, pager).
// Edit hands off to app.eventedit@full (replacing this screen); Delete removes
// the event, sets cacheShared('calDirty') and pops back to the calendar.

var calProvider = require('./calendar');

var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

var _busy = false;
var _err = null;

function dateLabel(d, utc) {
  var wd = utc ? d.getUTCDay() : d.getDay();
  var m = utc ? d.getUTCMonth() : d.getMonth();
  var dd = utc ? d.getUTCDate() : d.getDate();
  var yy = utc ? d.getUTCFullYear() : d.getFullYear();
  return DAYS[wd] + ', ' + MONTHS[m] + ' ' + dd + ', ' + yy;
}

// Lines for the "when" block. All-day dates are UTC midnights; end is
// exclusive, so a one-day event has end = start + 1 day.
function whenLines(env, ev) {
  if (ev.start == null) return [];
  var s = new Date(ev.start);
  if (ev.allDay) {
    var lastMs = (ev.end != null && ev.end > ev.start) ? ev.end - 86400000 : ev.start;
    var e = new Date(lastMs);
    if (lastMs <= ev.start) return [dateLabel(s, true), 'All day'];
    return [dateLabel(s, true) + ' –', dateLabel(e, true), 'All day'];
  }
  var en = new Date(ev.end != null && ev.end > ev.start ? ev.end : ev.start);
  var sameDay = s.toDateString() === en.toDateString();
  if (sameDay) {
    var range = formatClockTime(env, s);
    if (en.getTime() > s.getTime()) range += ' – ' + formatClockTime(env, en);
    return [dateLabel(s, false), range];
  }
  return [dateLabel(s, false) + ', ' + formatClockTime(env, s) + ' –',
          dateLabel(en, false) + ', ' + formatClockTime(env, en)];
}

// Google descriptions are often HTML. Keep the text and the line breaks.
function plainText(s) {
  s = String(s || '');
  if (s.indexOf('<') < 0 && s.indexOf('&') < 0) return s.trim();
  s = s.replace(/<\s*br\s*\/?>/gi, '\n')
       .replace(/<\s*\/\s*(p|div|li|h\d)\s*>/gi, '\n')
       .replace(/<\s*\/?\s*(ul|ol)[^>]*>/gi, '\n')
       .replace(/<\s*li[^>]*>/gi, '• ')
       .replace(/<[^>]*>/g, '')
       .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
       .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function setRowFont(ctx, font, bold) {
  if (bold) ctx.setFont(font, 'bold'); else ctx.setFont(font);
}

// Flatten the event into drawable rows: {kind:'text'|'label'|'gap', text, font, bold}.
function buildRows(ctx, env, ev, w) {
  var rows = [];
  function text(str, font, bold) {
    setRowFont(ctx, font, bold);
    var lines = wrapText(ctx, str, w);
    for (var i = 0; i < lines.length; i++) rows.push({ kind: 'text', text: lines[i], font: font, bold: bold });
  }
  function section(label, body) {
    if (!body) return;
    rows.push({ kind: 'gap' });
    rows.push({ kind: 'label', text: label });
    text(body, FONT.body, false);
  }
  text(ev.title || '(no title)', FONT.title, true);
  rows.push({ kind: 'gap' });
  var wl = whenLines(env, ev);
  for (var i = 0; i < wl.length; i++) text(wl[i], FONT.body, false);
  section('Location', String(ev.location || '').trim());
  section('Calendar', ev.calName || '');
  section('Notes', plainText(ev.desc));
  return rows;
}

function rowHeight(ctx, row) {
  if (row.kind === 'gap') return GAP * 2;
  if (row.kind === 'label') return FONT.label + GAP;
  setRowFont(ctx, row.font, row.bold);
  return Math.ceil(ctx.measureText('Mg').height * 1.25);
}

// Split rows into pages of height areaH. A page never starts with a gap, and
// a section label is never left alone at the bottom of a page.
function paginate(ctx, rows, areaH) {
  var pages = [[]], used = 0;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i], h = rowHeight(ctx, r);
    var need = h;
    if (r.kind === 'label' && rows[i + 1]) need += rowHeight(ctx, rows[i + 1]);
    if (used + need > areaH && pages[pages.length - 1].length) {
      pages.push([]); used = 0;
      if (r.kind === 'gap') continue;
    }
    pages[pages.length - 1].push(r);
    used += h;
  }
  return pages;
}

function payload(env) { return env.cacheShared('calView') || {}; }

function openEdit(env, ev) {
  var d = new Date(ev.start);
  var tok = (env.cacheShared('calComposeSeq') || 0) + 1;
  env.cacheShared('calComposeSeq', tok);
  env.cacheShared('calCompose', {
    _token: tok, mode: 'edit', eventId: ev.id, calId: ev.calId,
    title: ev.title, allDay: ev.allDay, start: ev.start, end: ev.end,
    date: ev.allDay
      ? { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate() }
      : { y: d.getFullYear(), m: d.getMonth(), d: d.getDate() }
  });
  // Replace this screen: saving the edit then returns to the calendar, not to
  // a details page showing the old values.
  env.back();
  env.navigate('app.eventedit@full()');
}

function remove(env, ev) {
  if (_busy) return;
  _busy = true; _err = null;
  Promise.resolve().then(function() { return calProvider.removeEvent(env, ev.id); })
    .then(function() {
      _busy = false;
      env.cacheShared('calDirty', true);
      env.back();
    })['catch'](function(e) {
      _busy = false; _err = String(e); if (env.timer) env.timer(50);
    });
}

module.exports = {
  name: 'app.eventview',
  params: {},

  init(env) { _busy = false; _err = null; },

  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var st = env.state, ev = payload(env);
      if (backPressed(env)) return true;   // unclaimed: the runtime pops
      var hit = env.input.hit;
      if (ev.writable && hit === 'ev_edit') { openEdit(env, ev); return claimed(); }
      if (ev.writable && hit === 'ev_delete') {
        if (st.confirmDel) { st.confirmDel = false; remove(env, ev); }
        else st.confirmDel = true;
        return true;
      }
      if (hit && st.confirmDel) { st.confirmDel = false; }
      var r = pageListInput(env, { stateKey: 'page' });
      if (r.handled) st.confirmDel = false;
      return r.repaint || r.handled || !!hit;
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h, st = env.state, ev = payload(env);
    if (st._tok !== ev._token) { st._tok = ev._token; st.page = 0; st.confirmDel = false; _err = null; }
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Event');

    var btnH = Math.max(uiPx(env, 56), uiMinTouchPx(env));
    var bottom = H - GAP;
    if (ev.writable) {
      var halfW = Math.floor((W - PAD * 2 - GAP) / 2);
      var by = bottom - btnH;
      drawButton(ctx, env, 'Edit', PAD, by, halfW, btnH, 'ev_edit', { size: FONT.body });
      drawButton(ctx, env, _busy ? 'Deleting...' : (st.confirmDel ? 'Tap to confirm' : 'Delete'),
                 W - PAD - halfW, by, halfW, btnH, 'ev_delete', { filled: !!st.confirmDel, size: FONT.body });
      bottom = by - GAP;
    }
    if (_err) {
      ctx.setFont(FONT.small); ctx.setColor('#000000');
      bottom -= FONT.small + GAP;
      ctx.fillText(truncateText(ctx, 'Error: ' + _err, W - PAD * 2), PAD, bottom);
    }

    var rows = buildRows(ctx, env, ev, W - PAD * 2);
    var pagerH = uiCompactPagerHeight(env);
    var top = y + GAP;
    var pages = paginate(ctx, rows, bottom - top);
    if (pages.length > 1) pages = paginate(ctx, rows, bottom - top - pagerH - GAP);
    env.cache('_pageList:page', { totalPages: pages.length });
    var page = Math.max(0, Math.min(st.page || 0, pages.length - 1));
    st.page = page;

    var cy = top, list = pages[page];
    for (var i = 0; i < list.length; i++) {
      var r = list[i], h = rowHeight(ctx, r);
      ctx.setColor('#000000');
      if (r.kind === 'label') sectionLabel(ctx, env, r.text, cy);
      else if (r.kind === 'text') {
        setRowFont(ctx, r.font, r.bold);
        ctx.fillText(r.text, PAD, cy);
      }
      cy += h;
    }

    if (!_busy) env.cancelTimers();
    if (pages.length > 1) {
      drawPageIndicator(ctx, env, page, pages.length, PAD, bottom - pagerH, W - PAD * 2, pagerH);
    }
  },

  destroy(env) { _busy = false; }
};
