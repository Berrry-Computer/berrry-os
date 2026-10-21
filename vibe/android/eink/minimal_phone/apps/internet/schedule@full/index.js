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
var _page = 0;
// Render -> onInput hand-off. Module vars, not env.cache: env.cache is one
// fixed-size process table with no eviction, and once it fills a new key is
// silently dropped -- pages and event taps then died only on a long-running
// device, never in the testbed.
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

function drawSchedulePageIndicator(ctx, env, page, total, x, y, w, h) {
  drawPageIndicator(ctx, env, page, total, x, y, w, h);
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

module.exports = {
  init: function (env) {
    _page = env.params && env.params.page != null ? Number(env.params.page) || 0 : 0;
    loadPlan(env);
  },

  destroy: function (env) {
    _plan = null;
  },

  // Input is handled here; render() is draw-only. Event blocks are laid out
  // from the plan and the page geometry, so render publishes their detail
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

      var pageCount = _pageCount;
      var before = _page;
      var sw = input.swipe;
      var key = input.key;
      if (key === 'ArrowRight' || key === 'DpadRight' || key === 'n') _page++;
      if (key === 'ArrowLeft' || key === 'DpadLeft' || key === 'p') _page--;
      if (sw && sw.active) {
        if (sw.dir === 'left') _page++;
        else if (sw.dir === 'right') _page--;
      }
      if (hit === '_page_next') _page++;
      if (hit === '_page_prev') _page--;
      var dotHit = /^_page_dot_(\d+)$/.exec(hit || '');
      if (dotHit) _page = Number(dotHit[1]) || 0;
      _page = Math.max(0, Math.min(_page, pageCount - 1));
      return _page !== before;
    });
  },

  render: function (ctx, env) {
    ctx.clear('#ffffff');


    var plan = freshPlan(env);
    var W = env.w, H = env.h;
    var embedded = isEmbedded(env);
    var title = (plan && plan.title) || 'Schedule';

    var subtitle = plan && plan.subtitle;
    // Progressive fill: while a background sweep runs, show "updating N/M" and
    // re-poll (freshPlan reloads the summary each time --fill republishes it).
    // Pure read/display surface: show live progress when a sweep is running (the AGENT
    // kicks refresh in the background — the widget never triggers a fetch itself), and
    // re-poll while it runs so freshPlan reloads the summary as it republishes.
    var rs = refreshStatus(env);
    if (rs) {
      subtitle = (subtitle ? subtitle + ' · ' : '') + 'updating ' + rs.done + '/' + rs.total;
      if (env.timer) env.timer(2500);
    } else if (env.cancelTimers) {
      env.cancelTimers();
    }
    var y;
    if (embedded) {
      // The host owns the header bar (modal_host draws Back + title). Hand it our
      // real data title/subtitle so it doesn't fall back to the spec name
      // ("schedule"), and don't redraw the title here — the timeline starts at top.
      if (env.cacheShared) {
        env.cacheShared('_modalHdr', { title: title, subtitle: subtitle || undefined });
      }
      y = PAD;
    } else {
      // Title + subtitle live in one compact header band (no separate row below
      // the rule), so the timeline reclaims that vertical space.
      y = drawHeader(ctx, env, title, subtitle ? { subtitle: subtitle } : null);
    }

    if (!plan || !plan.tracks || !plan.tracks.length) {
      // No plan on disk yet. Say what fills this screen and offer the way in.
      drawEmptyState(ctx, env, y, {
        title: 'No plan yet',
        body: 'Schedule lays out a day the agent planned for you as side-by-side timelines. Ask in the Terminal, e.g. "plan my Saturday in the Mission", and it shows up here.',
        action: embedded ? null : (hostSupports(env, 'pty') ? { label: 'Open Terminal', id: 'empty_action' } : null)
      });
      return;
    }

    var planStart = plan.start != null ? plan.start : 19;
    var planEnd = plan.end != null ? plan.end : 28;
    var gutterW = (plan.weather && plan.weather.hourly) ? 64 : 42;
    var trackGap = 6;
    var areaX = PAD + gutterW;
    var areaW = W - PAD - areaX;

    // --- paginate tracks so each column stays wide enough for full captions ---
    var allTracks = plan.tracks;
    var total = allTracks.length;
    var MIN_TRACK_W = 200;
    var perPage = plan.tracksPerPage || Math.max(1, Math.floor((areaW + trackGap) / (MIN_TRACK_W + trackGap)));
    if (perPage > total) perPage = total;
    var pageCount = Math.ceil(total / perPage);

    // onInput cannot recompute how many tracks fit per page, so publish it.
    _pageCount = pageCount;
    if (_page < 0) _page = 0;
    if (_page > pageCount - 1) _page = pageCount - 1;

    var evTargets = {};
    var startIdx = _page * perPage;
    var tracks = allTracks.slice(startIdx, startIdx + perPage);
    var n = tracks.length;
    var trackW = (areaW - trackGap * (n - 1)) / n;
    var packed = !!plan.packed;
    var range = pageTimeRange(tracks, planStart, planEnd, packed || plan.pageScale);
    var start = range.start;
    var end = range.end;
    var nt = env.system && env.system.time;
    var nd = (nt instanceof Date) ? nt : (typeof nt === 'number' ? new Date(nt) : null);
    var nowH = null;
    var currentPageDate = tracks[0] && tracks[0].date ? tracks[0].date : planDate(env);
    if (planIsMultiDay(plan)) {
      var dayTag = fmtDay(currentPageDate);
      var pageSub = dayTag + (subtitle ? ' - ' + subtitle : '');
      if (embedded) {
        if (env.cacheShared) env.cacheShared('_modalHdr', { title: title, subtitle: pageSub });
      } else {
        // Header was drawn before the page was known; repaint it with the day.
        ctx.setColor('#ffffff');
        ctx.fillRect(0, 0, W, y);
        ctx.setColor('#000000');
        drawHeader(ctx, env, title, { subtitle: pageSub });
      }
    }
    if (nd && currentPageDate === dateKey(env)) {
      nowH = nd.getHours() + nd.getMinutes() / 60;
      if (nowH < 12) nowH += 24; // past-midnight maps onto the 24..28 scale
    }

    // --- track headers (black bar, white text) ---
    // Packed plans lane-pack multiple venues per column, so a header can't name
    // one venue — the venue leads each block's label instead. Hide the bar then.
    var hdrY = y;
    ctx.setFont(FONT.small, 'bold');
    var hdrH = packed ? 0 : textHeight(ctx) + GAP;
    if (!packed) {
      for (var t = 0; t < n; t++) {
        var tx = areaX + t * (trackW + trackGap);
        drawTrackHeader(ctx, tracks[t], tx, hdrY, trackW, hdrH);
      }
    }

    // Footer: standard bottom page indicator + optional Open map button above it.
    var fpad = uiFooterBottomPad(env);
    var pagerH = pageCount > 1 ? uiCompactPagerHeight(env) : 0;
    var mapH = (embedded || plan.hideMapButton) ? 0 : uiPx(env, 48);
    var pagerTop = H - fpad - pagerH;
    var mapY = mapH ? (pagerH ? pagerTop - GAP - mapH : H - fpad - mapH) : 0;
    var topY = hdrY + hdrH + GAP;
    var bottomY = (mapH ? mapY : pagerTop) - GAP;
    var span = end - start;
    var pxH = (bottomY - topY) / span;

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

    drawHourlyWeather(ctx, plan, tracks, PAD, gutterW, topY, start, end, pxH);

    // --- event blocks ---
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
    // Claim the timeline area first (later zones win on overlap), so a swipe
    // that starts between blocks is owned by us, not by a host like modal_host.
    env.hitZone(areaX, topY, areaW, bottomY - topY, 'sched_bg');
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
    for (var ti = 0; ti < n; ti++) {
      var trk = tracks[ti];
      var bx = areaX + ti * (trackW + trackGap);
      var evs = trk.events || [];
      var boxes = layoutTrack(evs, blockPxH).boxes;
      for (var ei = 0; ei < evs.length; ei++) {
        var ev = evs[ei];
        var y0 = boxes[ei][0];
        var y1 = boxes[ei][1];
        var bh = y1 - y0;

        // Tappable: push the event detail view (directions / add to calendar).
        var evId = 'ev_' + ti + '_' + ei;
        env.hitZone(bx + 2, y0 + 1, trackW - 4, bh - 2, evId);
        evTargets[evId] = eventDetail(env, ev, trk);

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

        var innerX = bx + inset;
        var innerW = trackW - inset - 6;
        drawEventLabel(ctx, ev, innerX, y0, y1, innerW);
      }
    }

    // --- NOW line (live marker at device time) ---
    // Only meaningful on TODAY's schedule — a future/past day has no "now" on its
    // timeline, so don't draw the marker when viewing another date.
    if (nowH != null) {
      if (nowH >= start && nowH <= end) {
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

    // --- footer: Open map button (above) + standard page indicator (bottom) ---
    // Reset to black — the NOW-line block leaves the draw color white, and
    // drawButton/drawPageIndicator fill with the ambient color.
    ctx.setColor('#000000');
    if (mapH) {
      ctx.setFont(FONT.body, 'bold');
      var bw = Math.max(uiPx(env, 160), buttonWidth(ctx, 'Open map') + GAP * 2), bx2 = Math.floor((W - bw) / 2);
      drawButton(ctx, env, 'Open map', bx2, mapY, bw, mapH, 'open_map', { filled: true, size: FONT.body });
    }
    _evTargets = evTargets;
    drawSchedulePageIndicator(ctx, env, _page, pageCount, PAD, pagerTop, W - 2 * PAD, pagerH);
  }
};
