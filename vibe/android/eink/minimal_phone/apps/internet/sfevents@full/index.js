// Data: the newest summary/<YYYY-MM-DD>/<slug>/events.json whose slug is an
// events query (e.g. san-francisco__free-events), written by the agent. A list
// older than STALE_DAYS is not shown as "this week"; the screen asks for a
// refresh instead.
var STALE_DAYS = 7;
var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

var _data = null;
var _mtime = 0;
var _file = null;   // resolved events.json, relative to the data dir
var _date = null;   // its summary date folder, "YYYY-MM-DD"
var _gen = 0;       // bumped on every (re)load (tree deps)

function dirNames(env, rel) {
  try {
    if (env.fs && env.fs.readDirStat) {
      var st = env.fs.readDirStat(rel) || [];
      return st.filter(function(e) { return e.isDir; }).map(function(e) { return e.name; });
    }
    return (env.fs && env.fs.readDir && env.fs.readDir(rel)) || [];
  } catch (e) { return []; }
}

function findNewest(env) {
  var dates = dirNames(env, 'summary').filter(function(n) {
    return /^\d{4}-\d{2}-\d{2}$/.test(n);
  }).sort().reverse();
  for (var d = 0; d < dates.length; d++) {
    var slugs = dirNames(env, 'summary/' + dates[d]).filter(function(n) {
      return /(^|__|-)events?($|__|-)/.test(n);
    }).sort();
    for (var i = 0; i < slugs.length; i++) {
      var rel = 'summary/' + dates[d] + '/' + slugs[i] + '/events.json';
      var st = env.fs && env.fs.stat && env.fs.stat(rel);
      if (st && !st.isDir) return { file: rel, date: dates[d] };
    }
  }
  return null;
}

function dateFromKey(key) {
  var p = String(key || '').split('-');
  return new Date(+p[0], (+p[1] || 1) - 1, +p[2] || 1);
}

function prettyDate(key) {
  var d = dateFromKey(key);
  return MONTHS[d.getMonth()] + ' ' + d.getDate();
}

function isStale(env, key) {
  var now = (env.system && env.system.time) ? new Date(env.system.time) : new Date();
  var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return (today - dateFromKey(key)) / 86400000 > STALE_DAYS;
}

function mapPath() {
  return _file ? _file.replace(/events\.json$/, 'map.json') : null;
}

function loadData(env) {
  _gen++;
  var found = findNewest(env);
  _file = found ? found.file : null;
  _date = found ? found.date : null;
  var raw = _file && env.fs && env.fs.read(_file);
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
  var st = env.fs && env.fs.stat && env.fs.stat(_file);
  _mtime = (st && st.mtime) || 0;
  return _data;
}

// Re-resolve when the file changes or a newer summary folder appears.
function freshData(env) {
  var found = findNewest(env);
  var file = found ? found.file : null;
  var st = file && env.fs && env.fs.stat && env.fs.stat(file);
  var mt = (st && st.mtime) || 0;
  if (!_data || file !== _file || mt !== _mtime) return loadData(env);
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
  if (/^\d{4}-\d{2}-\d{2}$/.test(ev.date || '')) return ev.date;
  var base = _date || '';
  var m = /([A-Z][a-z][a-z])\s+(\d+)/.exec(ev.date || '');
  if (!m) return base;
  return base.slice(0, 4) + '-' + (MONTH_NUM[m[1]] || base.slice(5, 7)) + '-' + ('0' + m[2]).slice(-2);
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
    date: _date || '',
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
        if (!data || !mapPath()) return false;
        env.navigate('app.map@full()', { path: mapPath() });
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

  // Retained tree (uiTreeMode): header (subtitle + mode/map actions), then
  // the rows as a ui.pageList, or the empty state. Without a layer engine
  // render() paints the same tree.
  layout: function(env) { return uiTreeMode(env) ? eventsTree(env) : null; },

  render: function(ctx, env) {
    ctx.clear('#ffffff');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, eventsTree(env));
  }
};

function eventsTree(env) {
  var s = env.state;
  var data = freshData(env);
  var stale = !!(data && _date && isStale(env, _date));
  var title = 'Bay Events';
  var W = env.w, H = env.h;
  if (!data || stale) {
    var ey = uiHeaderHeight(env);
    var openTerm = hostSupports(env, 'pty') ? { label: 'Open Terminal', id: 'empty_action' } : null;
    var empty = stale ? {
      title: 'No recent events',
      body: 'The last list is from ' + prettyDate(_date) + '. Ask the agent in the Terminal for "free events in SF this week" to refresh it.',
      action: openTerm
    } : {
      title: 'No events yet',
      body: 'Bay Events lists free things happening around San Francisco, gathered by the agent on request. Ask in the Terminal, e.g. "free events in SF this week", and they appear here with venues and a map.',
      action: openTerm
    };
    // From y 0 under the header card: untranslated, white from the header down.
    return ui.zstack({ key: 'events' }, [ui.header(env, title), ui.canvas({
      key: 'empty', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, ey, empty.title, empty.body, !!openTerm, (env.input || {}).pressed || null],
      transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor('#ffffff');
        ctx.fillRect(0, Math.floor(ey), W, H - Math.floor(ey));
        ctx.setColor('#000000');
        drawEmptyState(ctx, env, ey, empty);
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  // The data's own title ("Free in SF") is the subtitle, dated by its folder.
  var sub = [data.title, _date ? prettyDate(_date) : null].filter(Boolean).join(' · ');
  var hopts = {
    subtitle: sub,
    actions: [
      { label: s.mode === 'venues' ? 'Events' : 'Venues', id: 'toggle_mode' },
      { label: 'Map', id: 'open_map' }
    ]
  };
  var y = uiHeaderHeight(env, hopts);

  var items = s.mode === 'venues' ? (data.venues || []) : (data.events || []);
  var pagerH = uiCompactPagerHeight(env);
  var bottomPad = uiFooterBottomPad(env);
  var listY = y;
  var listH = H - listY - pagerH - bottomPad - GAP;
  var rowH = uiTouchSize(env, 62, { min: 62, max: 112 });
  var venues = s.mode === 'venues';
  return ui.zstack({ key: 'events' }, [ui.header(env, title, hopts), ui.pageList(env, {
    items: items, y: listY, h: listH, rowH: rowH, stateKey: 'page',
    indicator: { x: PAD, y: H - bottomPad - pagerH, w: W - PAD * 2, h: pagerH },
    version: [_gen, s.mode],
    renderItem: function(i, x, rowY, w, ctx) {
      if (venues) drawVenueRow(ctx, env, items[i], x, rowY, w, rowH, i);
      else drawEventRow(ctx, env, items[i], x, rowY, w, rowH, i);
    }
  })]);
}
