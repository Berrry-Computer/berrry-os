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
var intents = require('./_intents.js');

var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

var _links = [];   // {url, place} behind this frame's link_N zones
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
       // <a href=u>label</a> -> "label (u)", so the target stays visible and
       // tappable once the tags are gone.
       .replace(/<\s*a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\s*\/\s*a\s*>/gi,
                function(m, href, label) {
                  var t = label.replace(/<[^>]*>/g, '').trim();
                  return (!t || t === href || href.indexOf(t) >= 0) ? href : t + ' (' + href + ')';
                })
       .replace(/<[^>]*>/g, '')
       .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
       .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// [{s, e, url}] char ranges of the web links in `text`.
var URL_RE = /(?:https?:\/\/|www\.)[^\s<>"']+/gi;
function findUrls(text) {
  var out = [], m;
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(text))) {
    var u = m[0].replace(/[.,;:!?)\]}]+$/, '');
    if (u.length < 5) continue;
    out.push({ s: m.index, e: m.index + u.length,
               url: /^www\./i.test(u) ? 'https://' + u : u });
  }
  return out;
}

function setRowFont(ctx, font, bold) {
  if (bold) ctx.setFont(font, 'bold'); else ctx.setFont(font);
}

// Flatten the event into drawable rows: {kind:'text'|'label'|'gap', text,
// font, bold, links}. `links` ([{a, b, url}], char offsets in the row) marks
// the tappable runs; a link wrapped over two rows gets a run on each.
function buildRows(ctx, env, ev, w) {
  var rows = [];
  function text(str, font, bold, links) {
    setRowFont(ctx, font, bold);
    var lines = wrapText(ctx, str, w);
    // wrapText keeps every row a verbatim slice of a paragraph, so walk the
    // source with a cursor to place each row and clip the link ranges to it.
    var cur = 0;
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i], at = str.indexOf(ln, cur);
      if (at < 0) at = cur;
      var row = { kind: 'text', text: ln, font: font, bold: bold };
      if (links && ln) {
        for (var k = 0; k < links.length; k++) {
          var a = Math.max(links[k].s, at), b = Math.min(links[k].e, at + ln.length);
          if (a < b) (row.links = row.links || []).push({ a: a - at, b: b - at, url: links[k].url, place: links[k].place });
        }
      }
      rows.push(row);
      cur = at + ln.length;
    }
  }
  function section(label, body, links) {
    if (!body) return;
    rows.push({ kind: 'gap' });
    rows.push({ kind: 'label', text: label });
    text(body, FONT.body, false, links);
  }
  text(ev.title || '(no title)', FONT.title, true);
  rows.push({ kind: 'gap' });
  var wl = whenLines(env, ev);
  for (var i = 0; i < wl.length; i++) text(wl[i], FONT.body, false);
  var linkable = intents.canOpenLink(env);
  // A location is a link itself (a meeting URL) or a place to look up on a
  // map; `place` links go through intents.openPlace instead of openLink.
  var loc = String(ev.location || '').trim();
  var locLinks = null;
  if (loc && linkable) {
    locLinks = findUrls(loc);
    if (!locLinks.length) locLinks = [{ s: 0, e: loc.length, url: loc, place: true }];
  }
  section('Location', loc, locLinks);
  section('Calendar', ev.calName || '');
  var notes = plainText(ev.desc);
  section('Notes', notes, linkable ? findUrls(notes) : null);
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

// Underline each link run (RULE thick, e-ink safe) and make the run plus the
// row's full height tappable.
function drawLinks(ctx, env, r, x, y, h) {
  var th = ctx.measureText('Mg').height;
  for (var i = 0; i < r.links.length; i++) {
    var l = r.links[i];
    var x0 = x + ctx.measureText(r.text.slice(0, l.a)).width;
    var lw = ctx.measureText(r.text.slice(l.a, l.b)).width;
    ctx.fillRect(x0, y + th + 1, lw, RULE);
    var id = 'link_' + _links.length;
    _links.push(l);
    env.hitZone(x0, y - Math.floor((h - th) / 2), lw, h, id);
  }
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
      if (hit && hit.indexOf('link_') === 0) {
        var l = _links[parseInt(hit.slice(5), 10)];
        var ok = l && (l.place
          ? intents.openPlace(env, l.url, {
              name: ev.title || l.url,
              label: whenLines(env, ev).join(' '),
              open: { spec: 'app.eventview@full()', key: 'calView', payload: ev }
            })
          : intents.openLink(env, l.url));
        if (l && !ok) env.log('eventview: no handler for ' + l.url);
        st.confirmDel = false;
        return true;
      }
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

    _links = [];
    var cy = top, list = pages[page];
    for (var i = 0; i < list.length; i++) {
      var r = list[i], h = rowHeight(ctx, r);
      ctx.setColor('#000000');
      if (r.kind === 'label') sectionLabel(ctx, env, r.text, cy);
      else if (r.kind === 'text') {
        setRowFont(ctx, r.font, r.bold);
        ctx.fillText(r.text, PAD, cy);
        if (r.links) drawLinks(ctx, env, r, PAD, cy, h);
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
