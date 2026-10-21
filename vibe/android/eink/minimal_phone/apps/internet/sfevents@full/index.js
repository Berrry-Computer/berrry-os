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
  if (s.page < 0) s.page = 0;
  if (s.page > totalPages - 1) s.page = totalPages - 1;
}

// Join the parts that are present. The old '(a) + " / " + (b)' left a dangling
// separator whenever one side was missing ("Mission /").
function metaLine(a, b) {
  var parts = [];
  if (a) parts.push(a);
  if (b) parts.push(b);
  return parts.join(' / ');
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

  // The when/cost columns were fixed at 134/84px, which truncated real times
  // ("Thu 8..." ) once the font scaled. Measure what they have to hold.
  ctx.setFont(FONT.small);
  var smallH = ctx.measureText('Mg').height;
  var whenW = Math.max(ctx.measureText('Mon 00:00pm').width, ctx.measureText(ev.time || '').width);
  var costW = ctx.measureText('free').width + GAP * 2;
  if (whenW > w * 0.34) whenW = Math.floor(w * 0.34);
  var topY = y + Math.floor((h - smallH * 2 - GAP) / 2);
  var botY = topY + smallH + GAP;

  ctx.fillText(fit(ctx, shortDate(ev.date), whenW), x, topY);
  ctx.fillText(fit(ctx, ev.time, whenW), x, botY);

  var mainX = x + whenW + GAP;
  var mainW = w - whenW - costW - GAP * 3;
  ctx.setFont(FONT.body, 'bold');
  var bodyH = ctx.measureText('Mg').height;
  ctx.fillText(fit(ctx, ev.name, mainW), mainX, y + Math.floor((h - bodyH - smallH - GAP) / 2));
  ctx.setFont(FONT.small);
  ctx.fillText(fit(ctx, metaLine(ev.area, ev.tag), mainW), mainX, botY);
  ctx.fillText(fit(ctx, shortCost(ev.cost), costW), x + w - costW, y + Math.floor((h - smallH) / 2));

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
  var vBodyH = ctx.measureText('Mg').height;
  ctx.setFont(FONT.small);
  var vSmallH = ctx.measureText('Mg').height;
  var vTop = y + Math.floor((h - vBodyH - vSmallH - GAP) / 2);
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(fit(ctx, v.name, w), x, vTop);
  ctx.setFont(FONT.small);
  ctx.fillText(fit(ctx, metaLine(v.area, v.watch), w), x, vTop + vBodyH + GAP);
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

  // Input is handled here; render() is draw-only. Row ids index the loaded
  // data, which this handler reloads itself; the page count comes via
  // env.cache because only render knows how many rows fit.
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var hit = (env.input || {}).hit;
      var data = freshData(env);

      if (hit === 'empty_action') { env.navigate('app.terminal@full()'); return true; }
      if (hit === 'toggle_mode') {
        s.mode = s.mode === 'venues' ? 'events' : 'venues';
        s.page = 0;
        return true;
      }
      if (hit === 'open_map') {
        env.navigate('app.map@full()', { path: MAP_PATH });
        return true;
      }
      if (hit && hit.indexOf('event:') === 0) {
        var ev = data && data.events && data.events[parseInt(hit.slice(6), 10)];
        if (!ev) return false;
        if (env.cacheShared) env.cacheShared('_eventDetail', eventDetail(ev));
        env.navigate('app.event@full()');
        return true;
      }
      if (hit && hit.indexOf('venue:') === 0) {
        var v = data && data.venues && data.venues[parseInt(hit.slice(6), 10)];
        if (!v) return false;
        if (env.cacheShared) env.cacheShared('_eventDetail', venueDetail(v));
        env.navigate('app.event@full()');
        return true;
      }
      return pageListInput(env, { stateKey: 'page' });
    });
  },

  render: function(ctx, env) {
    ctx.clear('#ffffff');
    var s = env.state;
    var data = freshData(env);
    var title = data && data.title ? data.title : 'SF Events';
    var y = drawHeader(ctx, env, title, {
      subtitle: data && data.subtitle,
      actions: [
        { label: s.mode === 'venues' ? 'Events' : 'Venues', id: 'toggle_mode' },
        { label: 'Map', id: 'open_map' }
      ]
    });

    if (!data) {
      drawEmptyState(ctx, env, y, {
        title: 'No events yet',
        body: 'SF Events lists free things happening around San Francisco, gathered by the agent on request. Ask in the Terminal, e.g. "free events in SF this week", and they appear here with venues and a map.',
        action: hostSupports(env, 'pty') ? { label: 'Open Terminal', id: 'empty_action' } : null
      });
      return;
    }

    var items = s.mode === 'venues' ? (data.venues || []) : (data.events || []);
    var H = env.h;
    var pagerH = uiCompactPagerHeight(env);
    var bottomPad = uiFooterBottomPad(env);
    var listY = y;
    var listH = H - listY - pagerH - bottomPad - GAP;
    var rowH = uiTouchSize(env, 62, { min: 62, max: 112 });
    var rowsPerPage = Math.max(1, Math.floor(listH / rowH));
    var totalPages = Math.max(1, Math.ceil(items.length / rowsPerPage));
    movePage(env, s, totalPages);
    // onInput cannot recompute how many rows fit, so publish the page count.
    env.cache('_pageList:page', { totalPages: totalPages });

    var start = s.page * rowsPerPage;
    var end = Math.min(items.length, start + rowsPerPage);
    ctx.clip(0, listY, env.w, listH);
    for (var i = start; i < end; i++) {
      var rowY = listY + (i - start) * rowH;
      if (s.mode === 'venues') drawVenueRow(ctx, env, items[i], PAD, rowY, env.w - PAD * 2, rowH, i);
      else drawEventRow(ctx, env, items[i], PAD, rowY, env.w - PAD * 2, rowH, i);
    }
    ctx.unclip();

    drawPageIndicator(ctx, env, s.page, totalPages, PAD, H - bottomPad - pagerH, env.w - PAD * 2, pagerH);
  }
};
