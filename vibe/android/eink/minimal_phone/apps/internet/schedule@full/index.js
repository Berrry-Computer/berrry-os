// Schedule — parallel "tracks" timeline, data-driven.
// Reads JSON from the data dir: { title, subtitle, start, end,
//   weather: { hourly: { "YYYY-MM-DD": [ { hour, temp, precip } ] } }, // optional
//   tracksPerPage: 2, // optional
//   tracks: [ { name, date, events: [ { label, start, end, star } ] } ] }
// Hours are 24h; past-midnight = 24..28 (e.g. 26 = 2am). Label lines split on '|'.
//
// Data file resolution (see docs/data-organization.md):
//   param `path`  -> explicit, e.g. summary/2026-06-30/brighton-beach/schedule.json
//   param `combo` -> summary/<today>/<combo>/schedule.json (short, wrap-safe;
//                    use when >1 combo shares today's date so sole-resolve fails)
//   param `date`  -> with combo, targets summary/<date>/<combo>/ (any day, not today)
//   param `plan`  -> legacy bare filename
//   no param      -> summary/<today>/<sole place-combo>/schedule.json
//   fallback      -> flat schedule.json
// [Open map] derives its sibling map.json from this file's own directory.

var _plan = null;
var _planFile = null;
var _planMtime = 0;
var _gen = 0;          // bumped on every (re)load (tree deps)
// Tree -> onInput hand-off. Module vars, not env.cache: env.cache is one
// fixed-size process table with no eviction, and once it fills a new key is
// silently dropped -- pages and event taps then died only on a long-running
// device, never in the testbed. The page itself is env.state.page (ui.pager).
var _pageCount = 1;
var _evTargets = {};   // current track page (paginate wide track sets so captions fit)

// Local date key (YYYY-MM-DD) from the device clock; keys the day's query folder.
function dateKey(env) {
  var t = env.system && env.system.time;
  var d = (t instanceof Date) ? t : (typeof t === 'number' ? new Date(t) : new Date());
  var m = ('0' + (d.getMonth() + 1)).slice(-2);
  var day = ('0' + d.getDate()).slice(-2);
  return d.getFullYear() + '-' + m + '-' + day;
}

// The single sub-directory of `dir`, or null if there are zero or many (then the
// caller can't disambiguate without an explicit path).
function soleSubdir(env, dir) {
  var list = env.fs && env.fs.readDirStat && env.fs.readDirStat(dir);
  if (!list || !list.length) return null;
  var found = null;
  for (var i = 0; i < list.length; i++) {
    if (list[i].isDir) {
      if (found) return null;
      found = list[i].name;
    }
  }
  return found;
}

// Sibling file in the same query folder (map.json next to schedule.json).
function siblingPath(file, name) {
  var i = file.lastIndexOf('/');
  return i < 0 ? name : file.substring(0, i + 1) + name;
}

// The plan's own date (from its summary/<date>/ path), falling back to today.
function planDate(env) {
  var m = /(\d{4}-\d{2}-\d{2})/.exec(planFile(env) || '');
  return m ? m[1] : dateKey(env);
}

// Live background-refresh progress for this plan's month, written by
// `venue-fetch --fill --rebuild`. Returns {done,total} while a sweep runs (so the
// header can show "updating N/M" and the widget re-polls as the summary refills),
// else null. Stale-while-revalidate: the summary already shows cached venues; this
// just signals more are landing.
function refreshStatus(env) {
  try {
    var mo = planDate(env).slice(0, 7);
    var s = env.fs && env.fs.read && env.fs.read('sources/_refresh/' + mo + '.json');
    if (!s) return null;
    var j = JSON.parse(s);
    if (!j || !j.running) return null;
    return { done: j.done || 0, total: j.total || 0 };
  } catch (e) { return null; }
}

// Build the event-detail handoff from a track event's pipe label + fields.
// Label convention: venue | act | genre/time | location.
function eventDetail(env, ev, trk) {
  var parts = (ev.label || '').split('|');
  return {
    venue: (parts[0] || '').trim(),
    act: (parts[1] || parts[0] || '').trim(),
    genre: (parts[2] || '').trim(),
    loc: (parts[3] || '').trim(),
    start: ev.start, end: ev.end,
    date: ev.date || (trk && trk.date) || planDate(env),
    lat: ev.lat, lon: ev.lon,
    url: ev.url || '',
    src: ev.src || '',
    doors: ev.doors || '',
    priceAge: ev.priceAge || '',
    desc: ev.desc || ''
  };
}

function planFile(env) {
  var p = env.params || {};
  if (p.path) return p.path;
  if (p.plan) return p.plan;
  // Short, wrap-safe alias for the two-combos-per-date case: `combo=east-bay`
  // -> summary/<today>/east-bay/schedule.json. Optional `date=YYYY-MM-DD`
  // targets a day other than today. Keeps inline-widget box lines short enough
  // that the terminal can't truncate/soft-wrap a long path.
  if (p.combo) return 'summary/' + (p.date || dateKey(env)) + '/' + p.combo + '/schedule.json';
  var dir = 'summary/' + dateKey(env);
  var combo = soleSubdir(env, dir);
  if (combo) return dir + '/' + combo + '/schedule.json';
  return 'schedule.json';
}

function loadPlan(env) {
  _gen++;
  var file = planFile(env);
  var raw = env.fs && env.fs.read(file);
  _planFile = file;
  if (!raw) { _plan = null; _planMtime = 0; return null; }
  try { _plan = JSON.parse(raw); } catch (e) { _plan = null; }
  var st = env.fs && env.fs.stat && env.fs.stat(file);
  _planMtime = (st && st.mtime) || 0;
  return _plan;
}

// Re-read the file when it changes on disk (mtime) so live edits to the
// plan show up without a widget hot-reload. Cheap: render is event-driven.
function freshPlan(env) {
  var file = planFile(env);
  if (_plan == null || file !== _planFile) return loadPlan(env);
  var st = env.fs && env.fs.stat && env.fs.stat(file);
  var mt = (st && st.mtime) || 0;
  if (mt !== _planMtime) return loadPlan(env);
  return _plan;
}

function fmtHour(h) {
  var mins = Math.round(h * 60);
  var ih = Math.floor(mins / 60);
  var mi = mins - ih * 60;
  var hh = (((ih % 24) + 24) % 24);
  var ap = hh < 12 ? 'a' : 'p';
  var d = hh % 12; if (d === 0) d = 12;
  var mm = mi ? ':' + ('0' + mi).slice(-2) : '';
  return d + mm + ap;
}

var WDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDay(key) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key || '');
  if (!m) return '';
  var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return WDAY[d.getDay()] + ' ' + MON[d.getMonth()] + ' ' + d.getDate();
}

// Does the plan span more than one date? Then each page names its day.
function planIsMultiDay(plan) {
  var seen = null;
  var tr = (plan && plan.tracks) || [];
  for (var i = 0; i < tr.length; i++) {
    if (!tr[i].date) continue;
    if (seen && tr[i].date !== seen) return true;
    seen = tr[i].date;
  }
  return false;
}

function titlePart(s) {
  return String(s || '').replace(/-/g, ' ').replace(/\b\w/g, function (m) {
    return m.toUpperCase();
  });
}

function compactLoc(loc) {
  loc = String(loc || '').trim();
  if (!loc) return '';
  // A plain street address ("2708 J St (Harlow's)") is already human text;
  // only city/hood slugs ("san-francisco/mission") get title-cased.
  if (loc.indexOf('/') < 0 && /\s/.test(loc)) return loc;
  var p = loc.split('/');
  var city = (p[0] || '').trim();
  var hood = (p[1] || '').trim();
  var cityLabel = city === 'san-francisco' ? 'SF' : titlePart(city);
  var hoodLabel = hood && hood !== '_' ? titlePart(hood) : '';
  if (cityLabel && hoodLabel) return cityLabel + ' / ' + hoodLabel;
  return hoodLabel || cityLabel || titlePart(loc);
}

function eventInfo(ev) {
  var parts = (ev.label || '').split('|');
  return {
    venue: (parts[0] || '').trim(),
    act: (parts[1] || '').trim(),
    genre: (parts[2] || '').trim(),
    loc: compactLoc(parts[3])
  };
}

function hourlyForTrack(plan, trk) {
  var hourly = plan && plan.weather && plan.weather.hourly;
  var date = trk && trk.date;
  if (!hourly || !date) return null;
  return hourly[date] || null;
}

function drawTrackHeader(ctx, trk, tx, y, w, h) {
  ctx.setColor('#000000');
  ctx.fillRect(tx, y, w, h);
  ctx.setColor('#ffffff');

  ctx.setFont(FONT.small, 'bold');
  var nm = truncateText(ctx, trk.name, w - GAP);
  var m = ctx.measureText(nm);
  ctx.fillText(nm, tx + (w - m.width) / 2, midTextY(ctx, y, h));
}

function drawHourlyWeather(ctx, plan, tracks, gutterX, gutterW, topY, start, end, pxH) {
  if (!plan || !plan.weather || !plan.weather.hourly) return;
  var slots = null;
  for (var ti = 0; ti < tracks.length && !slots; ti++) {
    slots = hourlyForTrack(plan, tracks[ti]);
  }
  if (!slots || !slots.length) return;
  ctx.setFont(FONT.small);
  for (var i = 0; i < slots.length; i++) {
    var s = slots[i];
    if (typeof s.hour !== 'number' || typeof s.temp !== 'number') continue;
    if (s.hour < start || s.hour > end) continue;
    var y = topY + (s.hour - start) * pxH;
    var label = Math.round(s.temp) + 'C';
    if (s.precip != null && s.precip >= 20) label += ' ' + Math.round(s.precip) + '%';
    var tw = ctx.measureText(label).width;
    ctx.setColor('#ffffff');
    ctx.fillRect(gutterX + gutterW - tw - 2, y + 5, tw + 3, FONT.small + 2);
    ctx.setColor('#000000');
    ctx.fillText(label, gutterX + gutterW - tw, y + 6);
  }
}

function drawEventLabel(ctx, ev, x, y0, y1, w) {
  var info = eventInfo(ev);
  var bh = y1 - y0;
  var bottomReserve = bh > 64 ? FONT.small + 12 : 4;
  var maxY = y1 - bottomReserve;
  var ty = y0 + 7;
  var primary = info.act || info.venue;

  ctx.setColor('#000000');
  if (primary) {
    var actFont = bh > 82 ? FONT.body : FONT.small;
    ctx.setFont(actFont, 'bold');
    ctx.fillText(truncateText(ctx, primary, w), x, ty);
    ty += actFont + 3;
  }

  if (info.venue && info.venue !== primary && ty + FONT.small <= maxY) {
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, info.venue, w), x, ty);
    ty += FONT.small + 2;
  }

  // Genre before address: "what kind of show" matters more than the street.
  if (info.genre && bh > 70 && ty + FONT.small <= maxY) {
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, info.genre, w), x, ty);
    ty += FONT.small + 2;
  }

  if (info.loc && bh > 90 && ty + FONT.small <= maxY) {
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, info.loc, w), x, ty);
  }

  if (bh > 64) {
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    ctx.fillText(fmtHour(ev.start) + '-' + fmtHour(ev.end),
      x, y1 - FONT.small - 6);
  }
}

function pageTimeRange(tracks, fallbackStart, fallbackEnd, pageScale) {
  var min = null, max = null;
  for (var i = 0; i < tracks.length; i++) {
    var evs = tracks[i].events || [];
    for (var j = 0; j < evs.length; j++) {
      var ev = evs[j];
      if (typeof ev.start !== 'number' || typeof ev.end !== 'number') continue;
      if (min == null || ev.start < min) min = ev.start;
      if (max == null || ev.end > max) max = ev.end;
    }
  }

  if (!pageScale || min == null || max == null) {
    return { start: fallbackStart, end: fallbackEnd };
  }

  var start = Math.floor(min);
  var end = Math.ceil(max);
  if (end - start < 3) end = start + 3;
  if (end - start < 5) {
    var mid = (min + max) / 2;
    start = Math.floor(mid - 2.5);
    end = start + 5;
    if (start < 0) { start = 0; end = 5; }
  }
  return { start: start, end: end };
}

// The dot hit zones drawSchedulePageIndicator adds on top of the stdlib
// indicator (ui.pager draws the indicator itself), at the same geometry.
function schedulePageDots(env, total, x, y, w, h) {
  if (!env || total <= 1 || total > 6) return;
  if (env.h && env.w && y + h > env.h - uiFooterBottomPad(env)) {
    var safeX = uiFooterHorizontalInset(env);
    x = safeX;
    w = env.w - safeX * 2;
    y = env.h - uiFooterBottomPad(env) - h;
  }
  var arrowW = uiIconSize(env, 44, { min: 36, max: 56, gain: 0.6 });
  var centerW = w - arrowW * 2;
  var centerX = x + arrowW;
  var dotW = Math.max(34, Math.floor(centerW / total));
  var dotsX = centerX + Math.floor((centerW - dotW * total) / 2);
  for (var p = 0; p < total; p++) {
    env.hitZone(dotsX + p * dotW, y, dotW, h, '_page_dot_' + p);
  }
}

function clampPage(env) {
  var pg = (env.state.page | 0);
  pg = Math.max(0, Math.min(pg, _pageCount - 1));
  env.state.page = pg;
  return pg;
}

// Hours on the now-line scale (past midnight = 24..28) when page `pageDate`
// is today, else null.
function nowHours(env, pageDate) {
  var nt = env.system && env.system.time;
  var nd = (nt instanceof Date) ? nt : (typeof nt === 'number' ? new Date(nt) : null);
  if (!nd || pageDate !== dateKey(env)) return null;
  var nowH = nd.getHours() + nd.getMinutes() / 60;
  if (nowH < 12) nowH += 24;
  return nowH;
}

// One page's geometry: its tracks, hour range, and the event boxes. Shared by
// the tree (event tap targets) and the page canvas (drawing).
function pageLayout(env, plan, pg, g) {
  var tracks = plan.tracks.slice(pg * g.perPage, pg * g.perPage + g.perPage);
  var n = tracks.length;
  var trackW = (g.areaW - g.trackGap * (n - 1)) / n;
  var packed = !!plan.packed;
  var range = pageTimeRange(tracks, g.planStart, g.planEnd, packed || plan.pageScale);
  var start = range.start, end = range.end;
  var topY = g.topY, bottomY = g.bottomY;
  var pxH = (bottomY - topY) / (end - start);
  // Short items get a two-line minimum height and are pushed below the
  // previous block in their track. If that pushes a track past the bottom,
  // shrink the hour scale for the blocks and retry.
  var MIN_BH = FONT.small * 2 + 16;
  function layoutTrack(evs, scale) {
    var out = [], lastBottom = -1;
    for (var i = 0; i < evs.length; i++) {
      var a0 = topY + (evs[i].start - start) * scale;
      var a1 = topY + (evs[i].end - start) * scale;
      if (a0 < lastBottom) a0 = lastBottom;
      if (a1 - a0 < MIN_BH) a1 = a0 + MIN_BH;
      lastBottom = a1;
      out.push([a0, a1]);
    }
    return { boxes: out, bottom: lastBottom };
  }
  var blockPxH = pxH;
  for (var pass = 0; pass < 4; pass++) {
    var worst = topY;
    for (var tj = 0; tj < n; tj++) {
      var lb = layoutTrack(tracks[tj].events || [], blockPxH).bottom;
      if (lb > worst) worst = lb;
    }
    if (worst <= bottomY) break;
    blockPxH *= (bottomY - topY) / (worst - topY);
  }
  var boxes = [];
  for (var ti = 0; ti < n; ti++) boxes.push(layoutTrack(tracks[ti].events || [], blockPxH).boxes);
  var pageDate = tracks[0] && tracks[0].date ? tracks[0].date : planDate(env);
  return { tracks: tracks, n: n, trackW: trackW, start: start, end: end, pxH: pxH,
           boxes: boxes, pageDate: pageDate };
}

// One track page: headers, hour grid, weather, event blocks, now line.
function drawSchedulePage(ctx, env, plan, L, g, nowH) {
  var areaX = g.areaX, areaW = g.areaW, topY = g.topY, bottomY = g.bottomY;
  var tracks = L.tracks, n = L.n, trackW = L.trackW, start = L.start, end = L.end, pxH = L.pxH;

  // --- track headers (black bar, white text) ---
  if (!plan.packed) {
    ctx.setFont(FONT.small, 'bold');
    for (var t = 0; t < n; t++) {
      var tx = areaX + t * (trackW + g.trackGap);
      drawTrackHeader(ctx, tracks[t], tx, g.hdrY, trackW, g.hdrH);
    }
  }

  // --- hour grid + labels ---
  ctx.setFont(FONT.small);
  for (var h = Math.ceil(start); h <= end; h++) {
    var gy = topY + (h - start) * pxH;
    ctx.setColor('#cccccc');
    ctx.setLineWidth(1);
    ctx.drawLine(areaX, gy, areaX + areaW, gy);
    ctx.setColor('#000000');
    ctx.fillText(fmtHour(h), PAD, gy - FONT.small / 2);
  }

  drawHourlyWeather(ctx, plan, tracks, PAD, g.gutterW, topY, start, end, pxH);

  // Claim the timeline area first (later zones win on overlap), so a swipe
  // that starts between blocks is owned by us, not by a host like modal_host.
  env.hitZone(areaX, topY, areaW, bottomY - topY, 'sched_bg');
  for (var ti = 0; ti < n; ti++) {
    var trk = tracks[ti];
    var bx = areaX + ti * (trackW + g.trackGap);
    var evs = trk.events || [];
    var boxes = L.boxes[ti];
    for (var ei = 0; ei < evs.length; ei++) {
      var ev = evs[ei];
      var y0 = boxes[ei][0];
      var y1 = boxes[ei][1];
      var bh = y1 - y0;

      // Tappable: push the event detail view (directions / add to calendar).
      env.hitZone(bx + 2, y0 + 1, trackW - 4, bh - 2, 'ev_' + ti + '_' + ei);

      // block: white fill, black border
      ctx.setColor('#ffffff');
      ctx.fillRect(bx + 2, y0 + 1, trackW - 4, bh - 2);
      ctx.setColor('#000000');
      ctx.setLineWidth(uiLine(env, 2));
      ctx.strokeRect(bx + 2, y0 + 1, trackW - 4, bh - 2);
      ctx.setLineWidth(1);

      // star = solid black left bar
      var inset = GAP;
      if (ev.star) {
        var starW = uiPx(env, 6);
        ctx.fillRect(bx + 2, y0 + 1, starW, bh - 2);
        inset = starW + GAP;
      }
      drawEventLabel(ctx, ev, bx + inset, y0, y1, trackW - inset - 6);
    }
  }

  // --- NOW line (live marker at device time) ---
  // Only meaningful on TODAY's schedule — a future/past day has no "now" on its
  // timeline, so don't draw the marker when viewing another date.
  if (nowH != null && nowH >= start && nowH <= end) {
    var ny = topY + (nowH - start) * pxH;
    ctx.setColor('#000000');
    ctx.setLineWidth(RULE);
    ctx.drawLine(areaX, ny, areaX + areaW, ny);
    ctx.setFont(FONT.small);
    var tag = 'Now ' + fmtHour(nowH);
    var tw = ctx.measureText(tag).width;
    ctx.fillRect(areaX + areaW - tw - 10, ny - FONT.small - 5, tw + 10, FONT.small + 5);
    ctx.setColor('#ffffff');
    ctx.fillText(tag, areaX + areaW - tw - 5, ny - FONT.small - 2);
  }
}

module.exports = {
  init: function (env) {
    env.state.page = env.params && env.params.page != null ? Number(env.params.page) || 0 : 0;
    loadPlan(env);
  },

  destroy: function (env) {
    _plan = null;
  },

  // Input is handled here; the tree is draw-only. Event blocks are laid out
  // from the plan and the page geometry, so the tree publishes their detail
  // payloads and the page count through module vars.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var input = env.input || {};
      var hit = input.hit;

      if (hit === 'empty_action') { env.navigate('app.terminal@full()'); return true; }
      if (hit && hit.indexOf('ev_') === 0) {
        var targets = _evTargets;
        var det = targets[hit];
        if (!det) return false;
        // Hand the event over in the nav params (1 KB cap), not only via
        // cacheShared: a new cacheShared key is silently dropped when the
        // process-wide cache table is full, and the detail view then shows
        // whatever event was tapped before.
        if (JSON.stringify(det).length < 900) {
          env.navigate('app.event@full()', { d: det });
        } else {
          env.cacheShared('_eventDetail', det);
          env.navigate('app.event@full()');
        }
        return true;
      }

      if (hit === 'open_map') {
        var mapPath = (env.params && env.params.mapPath) || siblingPath(planFile(env), 'map.json');
        env.navigate('app.map@full()', { path: mapPath });
        return true;
      }

      var before = clampPage(env), page = before;
      var key = input.key;
      // n/p and the D-pad on top of the pager's own arrows/swipes; dot taps.
      if (key === 'DpadRight' || key === 'n') page++;
      if (key === 'DpadLeft' || key === 'p') page--;
      var dotHit = /^_page_dot_(\d+)$/.exec(hit || '');
      if (dotHit) page = Number(dotHit[1]) || 0;
      if (page !== before) {
        env.state.page = Math.max(0, Math.min(page, _pageCount - 1));
        return env.state.page !== before;
      }
      var r = uiPagerInput(env, 'sched');
      if (r) return r.changed ? true : (r.repaint ? true : (r.handled ? claimed() : false));
      // No tree laid out yet: the old swipe/arrow paging.
      var sw = input.swipe;
      if (key === 'ArrowRight') page++;
      if (key === 'ArrowLeft') page--;
      if (sw && sw.active) {
        if (sw.dir === 'left') page++;
        else if (sw.dir === 'right') page--;
      }
      if (hit === '_page_next') page++;
      if (hit === '_page_prev') page--;
      env.state.page = Math.max(0, Math.min(page, _pageCount - 1));
      return env.state.page !== before;
    });
  },

  // Retained tree (uiTreeMode): header (per-page day subtitle on multi-day
  // plans), the track pages as a ui.pager (one kept canvas per page) with the
  // stdlib indicator + dot taps, and the Open map button. Embedded (modal_host)
  // and without a layer engine, render() paints the same tree.
  layout: function (env) { return uiTreeMode(env) ? scheduleTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#ffffff');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, scheduleTree(env));
  }
};

function scheduleTree(env) {
  var plan = freshPlan(env);
  var W = env.w, H = env.h;
  var embedded = isEmbedded(env);
  var title = (plan && plan.title) || 'Schedule';
  var pressed = (env.input || {}).pressed || null;

  var subtitle = plan && plan.subtitle;
  // Progressive fill: while a background sweep runs, show "updating N/M" and
  // re-poll (freshPlan reloads the summary each time --fill republishes it).
  // The AGENT kicks refresh in the background — the widget never fetches.
  var rs = refreshStatus(env);
  if (rs) {
    subtitle = (subtitle ? subtitle + ' · ' : '') + 'updating ' + rs.done + '/' + rs.total;
    if (env.timer) env.timer(2500);
  } else if (env.cancelTimers) {
    env.cancelTimers();
  }
  // Embedded: the host owns the header bar (modal_host draws Back + title).
  // Hand it our real title/subtitle; the timeline starts at top.
  if (embedded && env.cacheShared) env.cacheShared('_modalHdr', { title: title, subtitle: subtitle || undefined });
  var hopts = subtitle ? { subtitle: subtitle } : null;
  var y = embedded ? PAD : uiHeaderHeight(env, hopts);
  var kids = [];

  if (!plan || !plan.tracks || !plan.tracks.length) {
    // No plan on disk yet. Say what fills this screen and offer the way in.
    if (!embedded) kids.push(ui.header(env, title, hopts));
    var action = embedded ? null : (hostSupports(env, 'pty') ? { label: 'Open Terminal', id: 'empty_action' } : null);
    kids.push(ui.canvas({
      key: 'empty', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, y, !!action, pressed], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#ffffff');
        ctx.fillRect(0, Math.floor(y), W, H - Math.floor(y));
        ctx.setColor('#000000');
        drawEmptyState(ctx, env, y, {
          title: 'No plan yet',
          body: 'Schedule lays out a day the agent planned for you as side-by-side timelines. Ask in the Terminal, e.g. "plan my Saturday in the Mission", and it shows up here.',
          action: action
        });
      }
    }).enter({ opacity: 1, scale: 1 }));
    return ui.zstack({ key: 'sched' }, kids);
  }

  var gutterW = (plan.weather && plan.weather.hourly) ? 64 : 42;
  var trackGap = 6;
  var areaX = PAD + gutterW;
  var areaW = W - PAD - areaX;
  // --- paginate tracks so each column stays wide enough for full captions ---
  var total = plan.tracks.length;
  var MIN_TRACK_W = 200;
  var perPage = plan.tracksPerPage || Math.max(1, Math.floor((areaW + trackGap) / (MIN_TRACK_W + trackGap)));
  if (perPage > total) perPage = total;
  var pageCount = Math.ceil(total / perPage);
  _pageCount = pageCount;   // onInput cannot recompute how many tracks fit
  var page = clampPage(env);

  // Packed plans lane-pack multiple venues per column, so a header can't name
  // one venue — the venue leads each block's label instead. Hide the bar then.
  var hdrY = y;
  var hdrH = plan.packed ? 0 : uiMeasureText(env, 'Mg', FONT.small, 'bold').height + GAP;

  // Footer: standard bottom page indicator + optional Open map button above it.
  var fpad = uiFooterBottomPad(env);
  var pagerH = pageCount > 1 ? uiCompactPagerHeight(env) : 0;
  // Embedded too (the modal is how the terminal opens it); only a short inline
  // embed has no room for it.
  var mapH = (plan.hideMapButton || (embedded && H < 500)) ? 0 : uiPx(env, 48);
  var pagerTop = H - fpad - pagerH;
  var mapY = mapH ? (pagerH ? pagerTop - GAP - mapH : H - fpad - mapH) : 0;
  var bandBottom = mapH ? mapY : pagerTop;
  var g = {
    perPage: perPage, areaX: areaX, areaW: areaW, gutterW: gutterW, trackGap: trackGap,
    planStart: plan.start != null ? plan.start : 19, planEnd: plan.end != null ? plan.end : 28,
    hdrY: hdrY, hdrH: hdrH, topY: hdrY + hdrH + GAP, bottomY: bandBottom - GAP
  };

  var multiDay = planIsMultiDay(plan);
  var cur = pageLayout(env, plan, page, g);
  // Event tap targets for the page on screen (onInput reads them).
  var evTargets = {};
  for (var ti = 0; ti < cur.n; ti++) {
    var evs = cur.tracks[ti].events || [];
    for (var ei = 0; ei < evs.length; ei++) evTargets['ev_' + ti + '_' + ei] = eventDetail(env, evs[ei], cur.tracks[ti]);
  }
  _evTargets = evTargets;

  if (multiDay) {
    var pageSub = fmtDay(cur.pageDate) + (subtitle ? ' - ' + subtitle : '');
    if (embedded) {
      if (env.cacheShared) env.cacheShared('_modalHdr', { title: title, subtitle: pageSub });
    } else {
      kids.push(ui.header(env, title, { subtitle: pageSub }));
    }
  } else if (!embedded) {
    kids.push(ui.header(env, title, hopts));
  } else if (env.cacheShared) {
    // In app.modal_host: the host draws the header, so hand it our title.
    var mh = env.cacheShared('_modalHdr');
    if (!mh || mh.title !== title || mh.subtitle !== (subtitle || undefined))
      env.cacheShared('_modalHdr', { title: title, subtitle: subtitle || undefined });
  }

  // A page canvas spans the screen (untranslated: whole-pixel edges as the
  // old immediate draw; the last weather label hangs below the band) and is
  // white only over the band, under the header and the map button.
  kids.push(ui.pager(env, {
    key: 'sched', stateKey: 'page', count: pageCount, keys: true,
    x: 0, y: hdrY, w: W, h: bandBottom - hdrY,
    indicator: pagerH ? { x: PAD, y: pagerTop, w: W - 2 * PAD, h: pagerH } : null
  }, function (pg) {
    var L = pg === page ? cur : pageLayout(env, plan, pg, g);
    var nowH = nowHours(env, L.pageDate);
    var nowMin = nowH != null && nowH >= L.start && nowH <= L.end ? Math.floor(nowH * 60) : null;
    return ui.canvas({
      key: 'tracks', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [_gen, pg, W, H, JSON.stringify(g), nowMin],
      draw: function (ctx) {
        ctx.setColor('#ffffff');
        ctx.fillRect(0, Math.floor(hdrY), W, Math.ceil(bandBottom) - Math.floor(hdrY));
        drawSchedulePage(ctx, env, plan, L, g, nowH);
      }
    });
  }));

  if (mapH) {
    var bw = Math.max(uiPx(env, 160), Math.ceil(uiMeasureText(env, 'Open map', FONT.body, 'bold').width) + GAP * 4);
    var bx2 = Math.floor((W - bw) / 2);
    kids.push(ui.canvas({
      key: 'map', x: 0, y: 0, w: W, h: Math.ceil(mapY + mapH), origin: 'widget', zones: true,
      deps: [W, mapY, mapH, bw, pressed], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#000000');
        ctx.setFont(FONT.body, 'bold');
        drawButton(ctx, env, 'Open map', bx2, mapY, bw, mapH, 'open_map', { filled: true, size: FONT.body });
      }
    }).enter({ opacity: 1, scale: 1 }));
  }
  if (pagerH && pageCount <= 6) {
    kids.push(ui.canvas({
      key: 'dots', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, pageCount, pagerTop, pagerH], transition: _UI_CUT,
      draw: function () { schedulePageDots(env, pageCount, PAD, pagerTop, W - 2 * PAD, pagerH); }
    }).enter({ opacity: 1, scale: 1 }));
  }
  return ui.zstack({ key: 'sched' }, kids);
}
