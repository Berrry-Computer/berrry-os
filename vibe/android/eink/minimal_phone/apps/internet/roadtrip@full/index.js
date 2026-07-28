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
function loadTrip(env) {
  var raw = env.fs && env.fs.read && env.fs.read(tripFile(env));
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

var NOTE_LINE = 20, TITLE_H = 26, HEADER_H = 42, LEG_H = 38;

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
  params: {},

  init: function (env) {
    if (env.state.page == null) env.state.page = 0;
    if (env.cacheShared) {
      var t = loadTrip(env);
      env.cacheShared('_modalHdr', { title: t ? t.title : 'Road trip' });
    }
  },

  render: function (ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var trip = loadTrip(env);
    if (!trip || !trip.items) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No trip data', H / 2 - 9, W);
      return;
    }

    // left band holds the time column (arrival times + drive legs), line at its edge
    var timeW = 80, lineX = PAD + timeW, cx = lineX + 18, cw = W - cx - PAD;

    // --- subtitle band ---
    var top = 0;
    if (trip.subtitle) {
      ctx.setFont(FONT.small);
      var sub = wrap(ctx, trip.subtitle, W - PAD * 2);
      for (var s = 0; s < sub.length; s++) ctx.fillText(sub[s], PAD, 4 + s * NOTE_LINE);
      top = 4 + sub.length * NOTE_LINE + 6;
      ctx.setColor('#000000');
      ctx.fillRect(PAD, top, W - PAD * 2, RULE);
      top += 10;
    }

    var pagerH = uiCompactPagerHeight(env);
    var viewH = H - top - pagerH - GAP;

    // measure + paginate
    var rows = [];
    for (var i = 0; i < trip.items.length; i++)
      rows.push({ it: trip.items[i], h: measureRow(ctx, trip.items[i], cw) });
    var pages = paginate(rows, viewH);
    var totalPages = pages.length;

    // --- input: swipe / arrows / pager taps ---
    var pg = env.state.page || 0;
    var sw = env.input && env.input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left') pg++;
      if (sw.dir === 'right') pg--;
    }
    var k = env.input && env.input.key;
    if (k === 'ArrowRight' || k === 'ArrowDown') pg++;
    if (k === 'ArrowLeft' || k === 'ArrowUp') pg--;
    if (env.input && env.input.hit === '_page_next') pg++;
    if (env.input && env.input.hit === '_page_prev') pg--;
    if (pg < 0) pg = 0;
    if (pg > totalPages - 1) pg = totalPages - 1;
    env.state.page = pg;

    var pageRows = pages[pg] || [];

    ctx.clip(0, top, W, viewH);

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
        ctx.setColor('#000000'); ctx.setFont(FONT.body);
        ctx.fillText(d.header, PAD, ry + 8);
        ctx.fillRect(PAD, ry + HEADER_H - 10, W - PAD * 2, RULE);
        continue;
      }

      // incoming drive leg, reserved at the top of this stop's row
      if (d.drive) {
        ctx.setFont(FONT.small); ctx.setColor('#000000');
        var seg = String(d.drive).split('·');
        var t1 = '↓ ' + seg[0].trim();               // drive time
        var t2 = seg[1] ? seg[1].trim() : '';         // distance
        var w1 = ctx.measureText(t1).width;
        ctx.fillText(t1, lineX - 10 - w1, ry + 2);
        if (t2) { var w2 = ctx.measureText(t2).width; ctx.fillText(t2, lineX - 10 - w2, ry + 20); }
      }

      var cTop = ry + (d.drive ? LEG_H : 0);
      if (d.time) {
        ctx.setFont(FONT.small); ctx.setColor('#000000');
        var tw = ctx.measureText(d.time).width;
        ctx.fillText(d.time, lineX - 10 - tw, cTop + 6);
        ctx.setColor('#FFFFFF'); ctx.fillCircle(lineX, cTop + 12, 6);
        ctx.setColor('#000000');
        if (d.star) ctx.fillCircle(lineX, cTop + 12, 5);
        else { ctx.setLineWidth(RULE); ctx.drawCircle(lineX, cTop + 12, 5); }
      }
      ctx.setFont(FONT.body); ctx.setColor('#000000');
      ctx.fillText((d.star ? '★ ' : '') + d.title, cx, cTop + 3);
      if (d._nl && d._nl.length) {
        ctx.setFont(FONT.small);
        for (var n = 0; n < d._nl.length; n++)
          ctx.fillText(d._nl[n], cx, cTop + TITLE_H + n * NOTE_LINE);
      }
    }

    ctx.unclip();

    // pager
    if (totalPages > 1)
      drawPageIndicator(ctx, env, pg, totalPages, PAD, H - pagerH, W - PAD * 2, pagerH);
  }
};
