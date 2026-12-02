// Road-trip itinerary — PAGED timeline (e-ink: no scrolling), data-driven.
// Reads { title, subtitle, items:[ {time,title,note,star,dim} | {header} ] }
// from summary/<date>/<combo>/trip.json.
//   params: date + combo  -> summary/<date>/<combo>/trip.json
//           path          -> explicit file
//           none          -> flat trip.json
// Variable-height rows are packed into pages; swipe/arrows/pager flip pages.

function dateKey(env) {
  var t = env.system && env.system.time;
  var d = (t instanceof Date) ? t : (typeof t === 'number' ? new Date(t) : new Date());
  var m = ('0' + (d.getMonth() + 1)).slice(-2);
  var day = ('0' + d.getDate()).slice(-2);
  return d.getFullYear() + '-' + m + '-' + day;
}

function tripFile(env) {
  var p = env.params || {};
  if (p.path) return p.path;
  if (p.combo) return 'summary/' + (p.date || dateKey(env)) + '/' + p.combo + '/trip.json';
  return 'trip.json';
}

// Read fresh every call — the JSON is tiny and data files change out-of-band
// (they don't trigger hot reload), so caching by mtime risks going stale.
var _raw = null, _gen = 0;   // last text read; _gen bumps when it changes (tree deps)
function loadTrip(env) {
  var raw = env.fs && env.fs.read && env.fs.read(tripFile(env));
  if (raw !== _raw) { _raw = raw; _gen++; }
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

// Greedy word-wrap to pixel width; returns array of lines.
function wrap(ctx, text, maxW) {
  var words = String(text).split(/\s+/);
  var lines = [], cur = '';
  for (var i = 0; i < words.length; i++) {
    var t = cur ? cur + ' ' + words[i] : words[i];
    if (ctx.measureText(t).width <= maxW || !cur) { cur = t; }
    else { lines.push(cur); cur = words[i]; }
  }
  if (cur) lines.push(cur);
  return lines;
}

// Row metrics. These were raw pixel constants (20/26/42/38) while the FONT
// table scales with DPI, so on a 300dpi panel every line was taller than the
// space reserved for it: titles overlapped their notes, drive legs collided
// with each other, and the section header ran off the top. Derive them from
// the measured text instead.
var NOTE_LINE = 20, TITLE_H = 26, HEADER_H = 42, LEG_H = 38;
function syncMetrics(ctx) {
  ctx.setFont(FONT.small);
  NOTE_LINE = ctx.measureText('Mg').height + 4;
  ctx.setFont(FONT.body);
  TITLE_H = ctx.measureText('Mg').height + 8;
  ctx.setFont(FONT.label, 'bold');
  HEADER_H = ctx.measureText('MG').height + GAP * 3;
  LEG_H = NOTE_LINE * 2 + 8;
}

// ---- location awareness -------------------------------------------------
// Kick off a fix and stash it on env.cache. get() gives the immediate
// last-known fix; getFresh() upgrades to a live GPS fix when it lands. Each jni
// callback makes jni_bridge_pump() flag needs_render, so the re-render picks up
// the cached fix with no timer. The in-flight flag is CLEARED when get()
// settles (success or failure) and a timestamp gates retries, so a failed
// attempt (e.g. earlier handle-table exhaustion) never latches — it just backs
// off and retries.
//
// IMPORTANT: the fix is stored via cacheShared, NOT cache. The location
// provider resolves through env.jni.call callbacks, which run during
// jni_bridge_pump with NO active widget — and env.cache (per-widget) no-ops
// when there's no active widget, so the write would silently vanish.
// cacheShared uses a fixed namespace and works from any async context. Keys are
// prefixed to stay clear of other widgets; the fix is global anyway.
var LC_FIX = 'roadtrip_fix', LC_PEND = 'roadtrip_locPending', LC_TS = 'roadtrip_locTs';

function getFix(env) { return env.cacheShared && env.cacheShared(LC_FIX); }

function ensureFix(env) {
  if (!env.cacheShared) return;
  if (env.cacheShared(LC_FIX)) return;               // already have a fix
  if (env.cacheShared(LC_PEND)) return;              // attempt in flight
  var now = Date.now();
  if (now - (env.cacheShared(LC_TS) || 0) < 8000) return;   // backoff between tries
  var loc;
  try { loc = require('location'); } catch (e) { return; }
  if (loc.available && !loc.available(env)) return;   // Kindle: no backend, don't retry forever
  env.cacheShared(LC_PEND, 1);
  env.cacheShared(LC_TS, now);
  // get() resolves/rejects quickly (last-known cache), so clear the in-flight
  // flag here — that's what lets a later render retry if this attempt found
  // nothing.
  loc.get(env).then(function (f) {
    if (f && !env.cacheShared(LC_FIX)) env.cacheShared(LC_FIX, f);
    env.cacheShared(LC_PEND, null);
  }).catch(function () { env.cacheShared(LC_PEND, null); });
  // getFresh() may never settle (no internal timeout); treat it as a pure
  // upgrade and don't gate the pending flag on it.
  loc.getFresh(env).then(function (f) {
    if (f) { f.fresh = true; env.cacheShared(LC_FIX, f); }
  }).catch(function (e) { env.log && env.log('roadtrip loc: ' + e); });
}

function haversineMi(a, b, lat, lng) {
  var R = 3958.8, toR = Math.PI / 180;
  var dLat = (lat - a) * toR, dLng = (lng - b) * toR;
  var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(a * toR) * Math.cos(lat * toR) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

function parseMins(drive) {
  if (!drive) return 0;
  var t = String(drive).split('·')[0].trim();     // "1h05" | "50m" | "20m"
  var h = /(\d+)\s*h/.exec(t), m = /(\d+)\s*h?\s*0*(\d+)?\s*m?/.exec(t);
  if (h) { var mm = /h\s*0*(\d+)/.exec(t); return (+h[1]) * 60 + (mm ? +mm[1] : 0); }
  var mo = /(\d+)\s*m/.exec(t);
  return mo ? +mo[1] : 0;
}

// Match the fix to the nearest timed stop with coords. Returns {idx, mi}
// into the trip.items array, or null.
function nearestStop(items, fix) {
  var best = null;
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (it.lat == null || it.lng == null) continue;
    var mi = haversineMi(fix.lat, fix.lng, it.lat, it.lng);
    if (!best || mi < best.mi) best = { idx: i, mi: mi };
  }
  return best;
}

// Sum drive minutes of the legs still ahead of the nearest stop, to Ashland.
function etaMins(items, nearIdx) {
  var mins = 0;
  for (var i = nearIdx + 1; i < items.length; i++) {
    if (items[i].header) break;
    if (items[i].drive) mins += parseMins(items[i].drive);
  }
  return mins;
}

function agoStr(ms) {
  if (ms == null) return '';
  var s = Math.round(ms / 1000);
  if (s < 90) return s + 's ago';
  var m = Math.round(s / 60);
  if (m < 90) return m + 'm ago';
  return Math.round(m / 60) + 'h ago';
}

// Measure a row's height (also caches wrapped note lines on the item).
// A stop with an incoming drive leg reserves LEG_H at its top so the leg
// always travels with its destination stop (never orphaned by a page break).
function measureRow(ctx, it, cw) {
  if (it.header) return HEADER_H;
  ctx.setFont(FONT.small);
  it._nl = it.note ? wrap(ctx, it.note, cw) : [];
  return (it.drive ? LEG_H : 0) + TITLE_H + it._nl.length * NOTE_LINE + 20;
}

// Pack rows into pages that fit viewH. Avoids leaving a header orphaned at
// the bottom of a page.
function paginate(rows, viewH) {
  var pages = [], cur = [], used = 0;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var orphanHeader = r.it.header && used > 0 && (viewH - used) < HEADER_H + 70;
    if (cur.length && (used + r.h > viewH || orphanHeader)) {
      pages.push(cur); cur = []; used = 0;
    }
    cur.push(r); used += r.h;
  }
  if (cur.length) pages.push(cur);
  return pages;
}

module.exports = {
  name: 'app.roadtrip',
  // Shown by agents and apps in app.modal_host or inline in the terminal,
  // which draw the way out; not a launcher app (tools/audit-back.sh).
  modalChild: true,
  params: {},

  init: function (env) {
    if (env.state.page == null) env.state.page = 0;
    if (env.cacheShared) {
      var t = loadTrip(env);
      env.cacheShared('_modalHdr', { title: t ? t.title : 'Road trip' });
    }
  },

  // Input is handled here; render() is draw-only. Page count comes back through
  // env.cache because only render can measure how the rows paginate.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      return pageListInput(env, { stateKey: 'page' });
    });
  },

  // Retained tree (uiTreeMode): the subtitle/location band, then the packed
  // pages as a ui.pager (one kept canvas per page) with its indicator.
  // Without a layer engine (and embedded in modal_host) render() paints the
  // same tree.
  layout: function (env) { return uiTreeMode(env) ? tripTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, tripTree(env));
  }
};

function tripTree(env) {
  var W = env.w, H = env.h;
  var mc = env._ctx;
  mc.save();
  syncMetrics(mc);
  mc.restore();

  ensureFix(env);

  var trip = loadTrip(env);
  if (!trip || !trip.items) {
    return ui.zstack({ key: 'trip' }, [ui.canvas({
      key: 'none', x: 0, y: 0, w: W, h: H, deps: [W, H], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#FFFFFF');
        ctx.fillRect(0, 0, W, H);
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        centerText(ctx, 'No trip data', H / 2 - 9, W);
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  // left band holds the time column (arrival times + drive legs), line at its edge
  var timeW = Math.max(80, uiMeasureText(env, '00h 00m', FONT.small).width + GAP);
  var lineX = PAD + timeW, cx = lineX + 18, cw = W - cx - PAD;

  // --- location: mark where you are + build a live status line ---
  var fix = getFix(env);
  var near = fix ? nearestStop(trip.items, fix) : null;
  var locLine = null;
  for (var t0 = 0; t0 < trip.items.length; t0++) {
    trip.items[t0]._here = false; trip.items[t0]._passed = false;
  }
  if (near) {
    trip.items[near.idx]._here = true;
    for (var p = 0; p < near.idx; p++)
      if (trip.items[p].lat != null) trip.items[p]._passed = true;
    var here = trip.items[near.idx];
    var eta = etaMins(trip.items, near.idx);
    var whenFix = fix.age != null ? ' · ' + agoStr(fix.age) : '';
    if (eta > 0) {
      var eh = Math.floor(eta / 60), em = eta % 60;
      var etaS = eh ? (eh + 'h' + (em ? ('0' + em).slice(-2) : '')) : (em + 'm');
      locLine = '▶ Near ' + here.title.split('—')[0].trim() +
        ' · ~' + etaS + ' driving to Ashland' + whenFix;
    } else {
      locLine = '▶ You’re in Ashland' + whenFix;
    }
  }

  // --- subtitle band (measured here, drawn in its card) ---
  var top = 0, sub = null, ll = null;
  mc.save();
  if (trip.subtitle || locLine) {
    mc.setFont(FONT.small);
    var top0 = 4;
    if (trip.subtitle) { sub = wrap(mc, trip.subtitle, W - PAD * 2); top0 += sub.length * NOTE_LINE; }
    if (locLine) { ll = wrap(mc, locLine, W - PAD * 2); top0 += ll.length * NOTE_LINE; }
    top = top0 + 6;
  }
  var ruleY = top;
  if (sub || ll) top += 10;

  var pagerH = uiCompactPagerHeight(env);
  var viewH = H - top - pagerH - GAP;

  // measure + paginate
  var rows = [];
  for (var i = 0; i < trip.items.length; i++)
    rows.push({ it: trip.items[i], h: measureRow(mc, trip.items[i], cw) });
  mc.restore();
  var pages = paginate(rows, viewH);
  var totalPages = pages.length;

  var kids = [];
  var gen = [_gen, W, H, NOTE_LINE, TITLE_H, HEADER_H, LEG_H, fix ? [fix.lat, fix.lng, fix.age, !!fix.fresh] : null];
  if (sub || ll) {
    kids.push(ui.canvas({
      key: 'sub', x: 0, y: 0, w: W, h: Math.ceil(top), deps: [gen, locLine], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#FFFFFF');
        ctx.fillRect(0, 0, W, Math.ceil(top));
        ctx.setColor('#000000');
        ctx.setFont(FONT.small);
        var top0 = 4;
        if (sub) {
          for (var s = 0; s < sub.length; s++) ctx.fillText(sub[s], PAD, top0 + s * NOTE_LINE);
          top0 += sub.length * NOTE_LINE;
        }
        if (ll) {
          for (var l = 0; l < ll.length; l++) ctx.fillText(ll[l], PAD, top0 + l * NOTE_LINE);
        }
        ctx.setColor('#000000');
        ctx.fillRect(PAD, ruleY, W - PAD * 2, RULE);
      }
    }).enter({ opacity: 1, scale: 1 }));
  }

  kids.push(ui.pager(env, {
    key: 'page', stateKey: 'page', count: totalPages, keys: 'all',
    x: 0, y: top, w: W, h: viewH,
    indicator: { x: PAD, y: H - pagerH, w: W - PAD * 2, h: pagerH }
  }, function (pg) {
    return ui.canvas({
      key: 'page', x: 0, y: top, w: W, h: viewH, origin: 'widget', deps: [gen, pg, top, viewH],
      draw: function (ctx) {
        ctx.setColor('#FFFFFF');
        ctx.fillRect(0, top, W, viewH);
        drawTripPage(ctx, env, pages[pg] || [], top, lineX, cx, cw);
      }
    });
  }));
  return ui.zstack({ key: 'trip' }, kids);
}

// One page of packed rows, laid out from `top`.
function drawTripPage(ctx, env, pageRows, top, lineX, cx, cw) {
  // lay out this page from `top`, tracking y per row
  var y = top, laid = [];
  for (var j = 0; j < pageRows.length; j++) { laid.push(y); y += pageRows[j].h; }

  // dot y for each row (the stop marker sits below its incoming-leg area)
  function dotY(m) { return laid[m] + (pageRows[m].it.drive ? LEG_H : 0) + 12; }

  // route line spanning the dots of the timed stops on this page
  var first = -1, last = -1;
  for (var r = 0; r < pageRows.length; r++)
    if (!pageRows[r].it.header && pageRows[r].it.time) { if (first < 0) first = r; last = r; }
  if (first >= 0) {
    ctx.setColor('#000000'); ctx.setLineWidth(RULE);
    ctx.drawLine(lineX, dotY(first), lineX, dotY(last));
  }

  for (var m = 0; m < pageRows.length; m++) {
    var d = pageRows[m].it, ry = laid[m];
    if (d.header) {
      // Round 4 section label: bold caps, no rule under it.
      sectionLabel(ctx, env, d.header, ry + GAP);
      continue;
    }

    // incoming drive leg, reserved at the top of this stop's row
    if (d.drive) {
      ctx.setFont(FONT.small); ctx.setColor('#000000');
      var seg = String(d.drive).split('·');
      var t1 = '↓ ' + seg[0].trim();               // drive time
      var t2 = seg[1] ? seg[1].trim() : '';         // distance
      // The second line sat at a fixed +20, which is inside the first line
      // once the font scales; step by the measured line height instead.
      var w1 = ctx.measureText(t1).width;
      ctx.fillText(t1, lineX - 10 - w1, ry + 2);
      if (t2) {
        var w2 = ctx.measureText(t2).width;
        ctx.fillText(t2, lineX - 10 - w2, ry + 2 + NOTE_LINE);
      }
    }

    var cTop = ry + (d.drive ? LEG_H : 0);
    if (d.time) {
      ctx.setFont(FONT.small); ctx.setColor('#000000');
      var tw = ctx.measureText(d.time).width;
      ctx.fillText(d.time, lineX - 10 - tw, cTop + 6);
      ctx.setColor('#FFFFFF'); ctx.fillCircle(lineX, cTop + 12, d._here ? 8 : 6);
      ctx.setColor('#000000');
      if (d._here) {                                  // bullseye = you are here
        ctx.fillCircle(lineX, cTop + 12, 4);
        ctx.setLineWidth(RULE); ctx.drawCircle(lineX, cTop + 12, 8);
      } else if (d.star) ctx.fillCircle(lineX, cTop + 12, 5);
      else { ctx.setLineWidth(RULE); ctx.drawCircle(lineX, cTop + 12, 5); }
    }
    ctx.setFont(FONT.body, 'bold'); ctx.setColor('#000000');
    var pre = d._here ? '▶ ' : (d._passed ? '✓ ' : (d.star ? '★ ' : ''));
    ctx.fillText(truncateText(ctx, pre + d.title, cw), cx, cTop + 3);
    if (d._nl && d._nl.length) {
      ctx.setFont(FONT.small);
      for (var n = 0; n < d._nl.length; n++)
        ctx.fillText(d._nl[n], cx, cTop + TITLE_H + n * NOTE_LINE);
    }
  }
}
