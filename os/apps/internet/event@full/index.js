// Event detail — pushed when a block in app.schedule@full is tapped.
// Receives the tapped event in env.params.d (schedule), else via
// cacheShared('_eventDetail') (sfevents; the sender stashes it before navigate); copies it to state on init so the view
// survives hot-reload and can be seeded by the testbed.
//
// Actions (all via lib/_intents.js openUrl: Android ACTION_VIEW, no extra
// permissions; iOS openURL):
//   Directions        -> app.map directions to the venue (lib/_intents.js
//                        openDirections; openPlace's search when it has no
//                        lat/lon). Settings 'open links in Android': Google Maps.
//   Add to calendar   -> Google Calendar TEMPLATE prefilled with the show
//   Tickets           -> the event's source/ticket URL (only if present)
//
// Detail shape: { act, venue, genre, loc, date:"YYYY-MM-DD", start, end (24h
//                 decimal), lat, lon, url, doors, priceAge, desc }

var intents = require('./_intents.js');

var _d = null;

var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
           'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function z2(n) { return ('0' + n).slice(-2); }

// Decimal hour -> "9p" / "9:30p", or "21:00" / "21:30" when Settings says 24h.
function fmtHour(env, h) {
  var ih = Math.floor(h);
  var frac = h - ih;
  var hh = (((ih % 24) + 24) % 24);
  if (clockUses24h(env)) return z2(hh) + ':' + (frac >= 0.5 ? '30' : '00');
  var ap = hh < 12 ? 'a' : 'p';
  var d = hh % 12; if (d === 0) d = 12;
  var mm = frac >= 0.5 ? ':30' : '';
  return d + mm + ap;
}

// date "YYYY-MM-DD" + decimal hour (may be >=24 = past midnight) -> Date
function atHour(dateStr, hour) {
  var p = (dateStr || '').split('-');
  var base = new Date(+p[0], (+p[1] || 1) - 1, +p[2] || 1, 0, 0, 0, 0);
  return new Date(base.getTime() + Math.round(hour * 3600) * 1000);
}

function calStamp(d) {
  return d.getFullYear() + z2(d.getMonth() + 1) + z2(d.getDate()) +
    'T' + z2(d.getHours()) + z2(d.getMinutes()) + '00';
}

function dayLabel(dateStr) {
  var p = (dateStr || '').split('-');
  var d = new Date(+p[0], (+p[1] || 1) - 1, +p[2] || 1);
  return DOW[d.getDay()] + ' ' + MON[d.getMonth()] + ' ' + d.getDate();
}

function load(env) {
  // Preferred: the event rides in the nav params (one instance per event).
  var pd = env.params && env.params.d;
  if (pd && pd.act) { _d = pd; return _d; }
  var c = env.cacheShared && env.cacheShared('_eventDetail');
  if (c && c.act) { _d = c; env.state.detail = c; }
  else if (env.state && env.state.detail) { _d = env.state.detail; }
  return _d;
}

// Directions target: the venue pin (lat/lon when the schedule has it) plus a
// search query for the no-coordinates case. loc is a "city/hood" slug pair.
function directionsPlace(d) {
  var city = String(d.loc || '').split('/')[0].replace(/-/g, ' ');
  var pin = { name: d.venue || d.act || '', label: d.act || '' };
  if (typeof d.lat === 'number' && typeof d.lon === 'number') { pin.lat = d.lat; pin.lon = d.lon; }
  return { query: ((d.venue || '') + (city ? ', ' + city : '')).trim(), pin: pin };
}

// Source links: the event's own page and the venue's page, by hostname.
function sourceLinks(d) {
  var out = [], seen = {};
  [d.url, d.src].forEach(function (u) {
    if (!u || String(u).indexOf('http') !== 0) return;
    var host = String(u).replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[\/?#]/)[0];
    if (!host || seen[host]) return;
    seen[host] = true;
    out.push({ id: 'ev_src' + out.length, url: u, host: host });
  });
  return out;
}

function calendarUrl(d) {
  var s = atHour(d.date, d.start);
  var e = atHour(d.date, d.end != null ? d.end : d.start + 1);
  var text = encodeURIComponent((d.act || 'Show') + ' @ ' + (d.venue || ''));
  var loc = encodeURIComponent((d.venue || '') +
    (d.loc ? ', ' + d.loc.replace(/\s*·.*$/, '') : ''));
  var det = encodeURIComponent(
    [d.genre, d.priceAge, 'via Berrry OS live-music schedule']
      .filter(Boolean).join(' · '));
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE' +
    '&text=' + text + '&dates=' + calStamp(s) + '/' + calStamp(e) +
    '&location=' + loc + '&details=' + det + '&ctz=America/Los_Angeles';
}

module.exports = {
  init: function (env) { load(env); },

  destroy: function () { _d = null; },

  // Retained tree (uiTreeMode): header, then one canvas for the detail and
  // its action buttons (or the empty state). Without a layer engine render()
  // paints the same tree.
  layout: function (env) { return uiTreeMode(env) ? eventTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#ffffff');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, eventTree(env));
  },

  // Input is handled here; render() is draw-only. The URLs are built from the
  // loaded detail, so render publishes them for the handler.
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var hit = (env.input || {}).hit;
      if (!hit || hit.indexOf('ev_') !== 0) return false;
      if (hit.indexOf('ev_src') === 0) {
        var src = (env.cache('evActions') || {})[hit];
        return !!(src && intents.openLink(env, src));
      }
      if (hit === 'ev_dir') {
        var dp = _d ? directionsPlace(_d) : null;
        if (dp && typeof dp.pin.lat === 'number') return !!intents.openDirections(env, dp.pin);
        return !!(dp && intents.openPlace(env, dp.query, dp.pin));
      }
      var urls = env.cache('evActions') || {};
      var url = urls[hit];
      if (!url) return false;
      // There is no browser to hand off to on Kindle.
      if (!intents.openUrl(env, url)) { env.log && env.log('no browser for ' + url); return false; }
      return true;
    });
  }
};

// Minimal word-wrap: draws up to maxLines lines at font size fs, returns new y.
function wrap(ctx, text, x, y, w, fs, maxLines) {
  var words = (text || '').split(' ');
  var line = '', lines = 0;
  for (var i = 0; i < words.length; i++) {
    var t = line ? line + ' ' + words[i] : words[i];
    if (ctx.measureText(t).width > w && line) {
      ctx.fillText(line, x, y); y += fs + 2; line = words[i];
      if (++lines >= maxLines - 1) { break; }
    } else { line = t; }
  }
  if (line) { ctx.fillText(truncateText(ctx, line, w), x, y); y += fs + 2; }
  return y;
}

// Word-wrap that stops at maxY, ellipsizing the last visible line if it overflows.
function wrapClip(ctx, text, x, y, w, lineH, maxY) {
  var words = (text || '').split(/\s+/);
  var line = '';
  for (var i = 0; i < words.length; i++) {
    var t = line ? line + ' ' + words[i] : words[i];
    if (ctx.measureText(t).width > w && line) {
      if (y + lineH > maxY) {                        // next line won't fit
        ctx.fillText(truncateText(ctx, line + '…', w), x, y);
        return;
      }
      ctx.fillText(line, x, y); y += lineH; line = words[i];
    } else { line = t; }
  }
  if (line && y + lineH <= maxY + lineH) ctx.fillText(truncateText(ctx, line, w), x, y);
}

function eventTree(env) {
  // Always re-read the handoff: this widget is a singleton, so navigating
  // here again (a different tapped block) reuses the instance without a fresh
  // init(). load() reads the latest cacheShared('_eventDetail') each frame,
  // so the view tracks the most recently tapped event instead of the first.
  var d = load(env);
  var W = env.w, H = env.h;
  var act = (d && d.act) || 'Event';
  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.body);
  var title = truncateText(mc, act, W - 2 * PAD - 60);
  mc.restore();
  var hdr = ui.header(env, title);
  var top = uiHeaderHeight(env);

  if (!d) {
    return ui.zstack({ key: 'event' }, [hdr, ui.canvas({
      key: 'empty', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, top, (env.input || {}).pressed || null], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#ffffff');
        ctx.fillRect(0, 0, W, H);
        ctx.setColor('#000000');
        drawEmptyState(ctx, env, top, {
          title: 'No event selected',
          body: 'Open Schedule or Bay Events and tap an event to see its details here.'
        });
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  // Tickets only for a ticket seller's page; any other event page is a source link.
  var hasTix = !!(d.url && /^https?:\/\/([^\/]*\.)?(ticketweb|ticketmaster|eventbrite|dice|seetickets|tixr|etix|axs|ticketfly|showclix|prekindle|universe|tockify|humanitix)\./i.test(d.url));
  // onInput opens these; the URLs are built from the loaded detail.
  var srcs = sourceLinks(d);
  var actions = {
    ev_dir: '',
    ev_cal: calendarUrl(d),
    ev_tix: hasTix ? d.url : ''
  };
  for (var si = 0; si < srcs.length; si++) actions[srcs[si].id] = srcs[si].url;
  env.cache('evActions', actions);

  return ui.zstack({ key: 'event' }, [hdr, ui.canvas({
    key: 'body', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
    deps: [W, H, top, JSON.stringify(d), clockUses24h(env), (env.input || {}).pressed || null],
    transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#ffffff');   // opaque card: text antialiases onto white
      ctx.fillRect(0, 0, W, H);
      var y = top;
      var x = PAD, w = W - 2 * PAD;

      // Act (large)
      ctx.setColor('#000000');
      ctx.setFont(FONT.title, 'bold');
      y = wrap(ctx, act, x, y, w, FONT.title, 2) + GAP;

      // Venue · hood
      if (d.venue) {
        ctx.setFont(FONT.body);
        ctx.fillText(truncateText(ctx, d.venue, w), x, y); y += FONT.body + GAP / 2;
      }
      if (d.loc) {
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, d.loc, w), x, y); y += FONT.small;
      }

      // Rule
      y += GAP;
      y = drawRule(ctx, env, y) + GAP * 2;

      // When (this block's set window) + doors
      ctx.setFont(FONT.body, 'bold');
      var when = dayLabel(d.date) + ' · ' + fmtHour(env, d.start) +
        (d.end != null ? '–' + fmtHour(env, d.end) : '');
      ctx.fillText(when, x, y); y += FONT.body + GAP;

      ctx.setFont(FONT.small);
      if (d.doors) {
        ctx.fillText(truncateText(ctx, 'Doors ' + d.doors, w), x, y);
        y += FONT.small + 4;
      }

      // Genre + price/age
      if (d.genre) { ctx.fillText(truncateText(ctx, d.genre, w), x, y); y += FONT.small + 4; }
      if (d.priceAge) { ctx.fillText(truncateText(ctx, d.priceAge, w), x, y); y += FONT.small + 4; }

      // Source: each host underlined and tappable (opens in the browser).
      if (srcs.length) {
        var rowH = uiPx(env, 44);
        ctx.setFont(FONT.small, 'bold');
        var lx = x + ctx.measureText('Source ').width;
        ctx.fillText('Source', x, y + (rowH - FONT.small) / 2);
        ctx.setFont(FONT.small);
        for (var li = 0; li < srcs.length; li++) {
          var label = srcs[li].host + ' ↗';
          var lw = Math.min(ctx.measureText(label).width, x + w - lx);
          if (lw <= 0) break;
          var ty0 = y + (rowH - FONT.small) / 2;
          ctx.fillText(truncateText(ctx, label, lw + 1), lx, ty0);
          ctx.fillRect(lx, ty0 + FONT.small + 2, lw, 2);
          env.hitZone(lx - 6, y, lw + 12, rowH, srcs[li].id);
          lx += lw + GAP * 3;
        }
        y += rowH;
      }

      // --- action buttons, stacked and pinned toward the bottom ---
      var bh = uiPx(env, 56), gap = GAP;
      var nBtn = hasTix ? 3 : 2;
      var fpad = uiFooterBottomPad(env);
      var by = H - fpad - (bh * nBtn + gap * (nBtn - 1));

      // Description blurb — fills the gap between the meta and the buttons,
      // wrapped to width and clipped so it never collides with the buttons.
      if (d.desc) {
        y += GAP;
        ctx.setColor('#000000');
        y = drawRule(ctx, env, y) + GAP * 2;
        ctx.setFont(FONT.small);
        wrapClip(ctx, d.desc, x, y, w, FONT.small + 4, by - GAP);
      }

      ctx.setColor('#000000');
      drawButton(ctx, env, 'Directions', x, by, w, bh, 'ev_dir', { filled: true, size: FONT.body });
      var cy = by + bh + gap;
      drawButton(ctx, env, 'Add to calendar', x, cy, w, bh, 'ev_cal', { size: FONT.body });
      var ty = cy + bh + gap;
      if (hasTix) drawButton(ctx, env, 'Tickets', x, ty, w, bh, 'ev_tix', { size: FONT.body });
    }
  }).enter({ opacity: 1, scale: 1 })]);
}
