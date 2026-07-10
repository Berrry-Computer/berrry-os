var DATA_PATH = 'summary/2026-07-09/san-francisco__free-events/events.json';
var MAP_PATH = 'summary/2026-07-09/san-francisco__free-events/map.json';

var _data = null;
var _mtime = 0;

function loadData(env) {
  var raw = env.fs && env.fs.read(DATA_PATH);
  if (!raw) {
    _data = null;
    _mtime = 0;
    return null;
  }
  try {
    _data = JSON.parse(raw);
  } catch (e) {
    _data = null;
  }
  var st = env.fs && env.fs.stat && env.fs.stat(DATA_PATH);
  _mtime = (st && st.mtime) || 0;
  return _data;
}

function freshData(env) {
  var st = env.fs && env.fs.stat && env.fs.stat(DATA_PATH);
  var mt = (st && st.mtime) || 0;
  if (!_data || mt !== _mtime) return loadData(env);
  return _data;
}

function fit(ctx, text, maxW) {
  if (!text) return '';
  return truncateText(ctx, String(text), maxW);
}

function shortDate(date) {
  return String(date || '').replace(/^[A-Z][a-z][a-z] /, '');
}

function shortCost(cost) {
  cost = String(cost || '');
  if (cost === 'Free ticket') return 'Free tix';
  if (cost === 'Free RSVP') return 'Free RSVP';
  return cost;
}

var MONTH_NUM = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };

function eventDate(ev) {
  var m = /([A-Z][a-z][a-z])\s+(\d+)/.exec(ev.date || '');
  if (!m) return '2026-07-09';
  return '2026-' + (MONTH_NUM[m[1]] || '07') + '-' + ('0' + m[2]).slice(-2);
}

function timeHour(part, fallback) {
  part = String(part || '').trim().toLowerCase();
  if (!part || part === 'daytime' || part === 'evening') return fallback;
  var m = /^(\d{1,2})(?::(\d{2}))?\s*([ap])?/.exec(part);
  if (!m) return fallback;
  var h = parseInt(m[1], 10);
  var min = m[2] ? parseInt(m[2], 10) / 60 : 0;
  var ap = m[3];
  if (ap === 'p' && h < 12) h += 12;
  if (ap === 'a' && h === 12) h = 0;
  return h + min;
}

function eventHours(ev) {
  var t = String(ev.time || '');
  if (t === 'evening') return { start: 18, end: 21 };
  if (t === 'daytime') return { start: 12, end: 16 };
  var parts = t.split('-');
  var start = timeHour(parts[0], 12);
  var end = parts.length > 1 ? timeHour(parts[1], start + 1) : start + 1;
  if (end <= start) end += 12;
  if (end <= start) end = start + 1;
  return { start: start, end: end };
}

function eventDetail(ev) {
  var h = eventHours(ev);
  return {
    act: ev.name || 'Event',
    venue: ev.venue || ev.area || '',
    genre: ev.tag || '',
    loc: [ev.area, ev.cost].filter(Boolean).join(' · '),
    date: eventDate(ev),
    start: h.start,
    end: h.end,
    url: ev.url || '',
    priceAge: ev.cost || '',
    desc: ev.note || ''
  };
}

function venueDetail(v) {
  return {
    act: v.name || 'Venue',
    venue: v.name || '',
    genre: 'venue calendar',
    loc: v.area || '',
    date: '2026-07-09',
    start: 12,
    end: 13,
    url: v.url || '',
    priceAge: '',
    desc: v.watch || ''
  };
}

function movePage(env, s, totalPages) {
  var sw = env.input.swipe;
  if (sw && sw.active) {
    if (sw.dir === 'left') s.page++;
    if (sw.dir === 'right') s.page--;
  }
  var key = env.input.key;
  if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'Page_Down' || key === ' ' || key === 'j') s.page++;
  if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'Page_Up' || key === 'k') s.page--;
  if (env.input.hit === '_page_next') s.page++;
  if (env.input.hit === '_page_prev') s.page--;
  if (s.page < 0) s.page = 0;
  if (s.page > totalPages - 1) s.page = totalPages - 1;
}

function drawEventRow(ctx, env, ev, x, y, w, h, idx) {
  var pressed = env.input.pressed === 'event:' + idx;
  if (pressed) {
    ctx.setColor('#000000');
    ctx.fillRect(0, y, env.w, h);
    ctx.setColor('#ffffff');
  } else {
    ctx.setColor('#000000');
  }

  var whenW = 134;
  var costW = 84;
  ctx.setFont(FONT.small);
  ctx.fillText(fit(ctx, shortDate(ev.date), whenW), x, y + 7);
  ctx.fillText(fit(ctx, ev.time, whenW), x, y + 31);

  var mainX = x + whenW + GAP;
  var mainW = w - whenW - costW - GAP * 3;
  ctx.setFont(FONT.body);
  ctx.fillText(fit(ctx, ev.name, mainW), mainX, y + 4);
  ctx.setFont(FONT.small);
  var meta = (ev.area || '') + ' / ' + (ev.tag || '');
  ctx.fillText(fit(ctx, meta, mainW), mainX, y + 31);
  ctx.fillText(fit(ctx, shortCost(ev.cost), costW), x + w - costW, y + 18);

  if (!pressed) {
    ctx.setColor('#000000');
    ctx.setAlpha(0.28);
    ctx.fillRect(x, y + h - 1, w, 1);
    ctx.setAlpha(1);
  }
  env.hitZone(0, y, env.w, h, 'event:' + idx);
}

function drawVenueRow(ctx, env, v, x, y, w, h, idx) {
  var pressed = env.input.pressed === 'venue:' + idx;
  if (pressed) {
    ctx.setColor('#000000');
    ctx.fillRect(0, y, env.w, h);
    ctx.setColor('#ffffff');
  } else {
    ctx.setColor('#000000');
  }
  ctx.setFont(FONT.body);
  ctx.fillText(fit(ctx, v.name, w), x, y + 4);
  ctx.setFont(FONT.small);
  ctx.fillText(fit(ctx, (v.area || '') + ' / ' + (v.watch || ''), w), x, y + 31);
  if (!pressed) {
    ctx.setAlpha(0.28);
    ctx.fillRect(x, y + h - 1, w, 1);
    ctx.setAlpha(1);
  }
  env.hitZone(0, y, env.w, h, 'venue:' + idx);
}

module.exports = {
  name: 'app.sfevents',
  params: {},

  init: function(env) {
    initState(env, { page: 0, mode: 'events' });
    loadData(env);
  },

  destroy: function(env) {
    _data = null;
  },

  render: function(ctx, env) {
    ctx.clear('#ffffff');
    if (handleBack(env)) return;

    var s = env.state;
    var data = freshData(env);
    var title = data && data.title ? data.title : 'SF Events';
    var y = drawHeader(ctx, env, title, {
      subtitle: data && data.subtitle,
      actions: [
        { label: s.mode === 'venues' ? 'events' : 'venues', id: 'toggle_mode' },
        { label: 'map', id: 'open_map' }
      ]
    });

    if (env.input.hit === 'toggle_mode') {
      s.mode = s.mode === 'venues' ? 'events' : 'venues';
      s.page = 0;
    }
    if (env.input.hit === 'open_map') {
      env.navigate('app.map@full()', { path: MAP_PATH });
      return;
    }

    if (!data) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      ctx.fillText('No event data', PAD, y + 24);
      return;
    }

    var items = s.mode === 'venues' ? (data.venues || []) : (data.events || []);
    var H = env.h;
    var pagerH = uiCompactPagerHeight(env);
    var bottomPad = uiFooterBottomPad(env);
    var listY = y + GAP;
    var listH = H - listY - pagerH - bottomPad - GAP;
    var rowH = 62;
    var rowsPerPage = Math.max(1, Math.floor(listH / rowH));
    var totalPages = Math.max(1, Math.ceil(items.length / rowsPerPage));
    movePage(env, s, totalPages);

    var start = s.page * rowsPerPage;
    var end = Math.min(items.length, start + rowsPerPage);
    ctx.clip(0, listY, env.w, listH);
    for (var i = start; i < end; i++) {
      var rowY = listY + (i - start) * rowH;
      if (s.mode === 'venues') drawVenueRow(ctx, env, items[i], PAD, rowY, env.w - PAD * 2, rowH, i);
      else drawEventRow(ctx, env, items[i], PAD, rowY, env.w - PAD * 2, rowH, i);
    }
    ctx.unclip();

    if (env.input.hit && env.input.hit.indexOf('event:') === 0) {
      var ei = parseInt(env.input.hit.slice(6), 10);
      var ev = data.events && data.events[ei];
      if (ev) {
        if (env.cacheShared) env.cacheShared('_eventDetail', eventDetail(ev));
        env.navigate('app.event@full()');
      }
      return;
    }
    if (env.input.hit && env.input.hit.indexOf('venue:') === 0) {
      var vi = parseInt(env.input.hit.slice(6), 10);
      var v = data.venues && data.venues[vi];
      if (v) {
        if (env.cacheShared) env.cacheShared('_eventDetail', venueDetail(v));
        env.navigate('app.event@full()');
      }
      return;
    }

    drawPageIndicator(ctx, env, s.page, totalPages, PAD, H - bottomPad - pagerH, env.w - PAD * 2, pagerH);
  }
};
