// app.soccer@full — live soccer scores via ESPN's keyless scoreboard API.
// Data: https://site.api.espn.com/apis/site/v2/sports/soccer/<league>/scoreboard
// Live matches refresh on a 30s timer; scheduled/finished on 5min.

// months: the 1-based months a league plays in, so a first run opens on a
// league that has matches (World Cup only in a tournament June/July).
var LEAGUES = [
  { id: 'eng.1',        label: 'EPL',       months: [8, 9, 10, 11, 12, 1, 2, 3, 4, 5] },
  { id: 'uefa.champions', label: 'UCL',     months: [9, 10, 11, 12, 1, 2, 3, 4, 5] },
  { id: 'esp.1',        label: 'La Liga',   months: [8, 9, 10, 11, 12, 1, 2, 3, 4, 5] },
  { id: 'usa.1',        label: 'MLS',       months: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
  { id: 'fifa.world',   label: 'World Cup', months: [6, 7], years: [2026, 2030, 2034] }
];

function firstInSeason() {
  var now = new Date(), mo = now.getMonth() + 1, yr = now.getFullYear();
  for (var i = 0; i < LEAGUES.length; i++) {
    var lg = LEAGUES[i];
    if (lg.years && lg.years.indexOf(yr) < 0) continue;
    if (lg.months.indexOf(mo) >= 0) return i;
  }
  return 0;
}

var _inflight = {};
var _gen = 0;   // bumped wherever s.data changes (tree deps)
var MONTHS = MONTH_ABBR;

function dateKey(d) {
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
}

function addDays(d, n) {
  var x = new Date(d.getTime());
  x.setDate(x.getDate() + n);
  return x;
}

function recentDates() {
  var today = new Date();
  return dateKey(addDays(today, -21)) + '-' + dateKey(today);
}

function upcomingDates() {
  var today = new Date();
  return dateKey(addDays(today, -1)) + '-' + dateKey(addDays(today, 45));
}

function shortDate(iso) {
  if (!iso) return 'FT';
  var dt = new Date(iso);
  return MONTHS[dt.getMonth()] + ' ' + dt.getDate();
}

function parseMatches(json) {
  var events = (json && json.events) || [];
  var matches = [];
  var hasLive = false;
  for (var i = 0; i < events.length; i++) {
    var e = events[i];
    var comp = (e.competitions && e.competitions[0]) || {};
    var cs = comp.competitors || [];
    var home = null, away = null;
    for (var j = 0; j < cs.length; j++) {
      var t = { abbr: cs[j].team.abbreviation || '', name: cs[j].team.shortDisplayName || cs[j].team.displayName || '', score: cs[j].score != null ? cs[j].score : '' };
      if (cs[j].homeAway === 'home') home = t; else away = t;
    }
    var st = (e.status && e.status.type) || {};
    var state = st.state; // pre | in | post
    if (state === 'in') hasLive = true;
    matches.push({
      id: e.id || e.uid || e.date + ':' + (e.shortName || e.name || ''),
      home: home, away: away,
      state: state,
      detail: st.shortDetail || st.detail || '',
      date: e.date
    });
  }
  return { matches: matches, hasLive: hasLive };
}

function sortMatches(matches) {
  var rank = { in: 0, pre: 1, post: 2 };
  matches.sort(function(a, b) {
    var r = (rank[a.state] || 3) - (rank[b.state] || 3);
    if (r !== 0) return r;
    if (a.state === 'post' && b.state === 'post') return (b.date || '').localeCompare(a.date || '');
    return (a.date || '').localeCompare(b.date || '');
  });
  return matches;
}

function fillWithPast(d, maxRows) {
  var matches = d.matches || [];
  var current = [];
  var past = [];
  var seen = {};
  for (var i = 0; i < matches.length; i++) {
    if (matches[i].id) seen[matches[i].id] = true;
    if (matches[i].state === 'post') past.push(matches[i]);
    else current.push(matches[i]);
  }
  var prev = d.pastMatches || [];
  for (var j = 0; j < prev.length; j++) {
    if (prev[j].id && seen[prev[j].id]) continue;
    past.push(prev[j]);
  }
  past.sort(function(a, b) { return (b.date || '').localeCompare(a.date || ''); });
  var out = current.slice();
  var room = Math.max(0, maxRows - out.length);
  for (var k = 0; k < past.length && k < room; k++) out.push(past[k]);
  return out.length ? out : past.slice(0, maxRows);
}

function fetchLeague(env, force) {
  var s = env.state;
  var lg = LEAGUES[s.tab].id;
  var now = Date.now();
  var d = s.data[lg];
  if (!force && _inflight[lg]) return;
  // Freshness: 30s if anything live, else 5min.
  if (!force && d && d.fetchedAt) {
    var maxAge = d.hasLive ? 30000 : 300000;
    if (now - d.fetchedAt < maxAge) return;
  }
  // Host says there is no network: record it once instead of firing requests
  // that can only fail.
  if (netUnavailable(env)) {
    var off = s.data[lg] || {};
    off.error = NET_OFFLINE_MSG;
    off.errorDetail = '';
    off.fetchedAt = now;
    s.data[lg] = off;
    _gen++;
    return;
  }
  _inflight[lg] = true;
  var url = 'https://site.api.espn.com/apis/site/v2/sports/soccer/' + lg + '/scoreboard';
  var boardUrl = url + '?dates=' + upcomingDates();
  var triedPlain = false;
  env.http(boardUrl, {}, function onBoard(res) {
    // ESPN sometimes answers a dates= range with 400 "Failed to get events
    // endpoint" while the plain scoreboard (this matchweek) still works.
    if (!triedPlain && !isNetError(res) && (!res.json || res.status >= 400)) {
      triedPlain = true;
      env.http(url, {}, onBoard);
      return;
    }
    _inflight[lg] = false;
    if (res.error || !res.json || res.status >= 400) {
      // Keep whatever we already had: stale scores beat an error screen, and on
      // a tethered Kindle "curl exit 6" is the normal state, not a fault.
      var prev = s.data[lg] || {};
      var raw = netErrorDetail(res);
      if (raw) env.log('soccer: ' + lg + ' fetch failed: ' + raw);
      prev.error = isNetError(res) ? netErrorText(res, env) : 'Score service unavailable';
      prev.errorDetail = raw;
      prev.fetchedAt = now;
      s.data[lg] = prev;
      _gen++;
      return;
    }
    var parsed = parseMatches(res.json);
    var cur = s.data[lg] || {};
    s.data[lg] = { matches: sortMatches(parsed.matches), pastMatches: cur.pastMatches || [], hasLive: parsed.hasLive, fetchedAt: Date.now(), error: null, errorDetail: null };
    _gen++;
  });

  env.http(url + '?dates=' + recentDates(), {}, function(res) {
    if (res.error || !res.json) return;
    var parsed = parseMatches(res.json);
    var past = [];
    for (var i = 0; i < parsed.matches.length; i++) {
      if (parsed.matches[i].state === 'post') past.push(parsed.matches[i]);
    }
    past.sort(function(a, b) { return (b.date || '').localeCompare(a.date || ''); });
    var cur = s.data[lg] || {};
    cur.pastMatches = past;
    s.data[lg] = cur;
    _gen++;
  });
}

function kickoff(iso, env) {
  if (!iso) return '';
  var dt = new Date(iso);
  var h = dt.getHours(), m = dt.getMinutes();
  if (clockUses24h(env)) return pad2(h) + ':' + pad2(m);
  var ap = h >= 12 ? 'pm' : 'am';
  var h12 = h % 12; if (h12 === 0) h12 = 12;
  return h12 + ':' + pad2(m) + ap;
}

module.exports = {
  init: function(env) {
    // First run opens on the first league in season (EPL most of the year);
    // after that the last tab the user picked is kept.
    initState(env, { tab: firstInSeason(), data: {} });
    if (!(env.state.tab >= 0 && env.state.tab < LEAGUES.length)) env.state.tab = 0;
    if (!env.state.data) env.state.data = {};
    fetchLeague(env, true);
    env.timer(15000); // re-check freshness; fetch throttles itself
  },

  // Input is handled here; render() is draw-only. Match rows come from fetched
  // data only render assembles, so it publishes the row targets via env.cache.
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var hit = (env.input || {}).hit;

      if (hit && hit.indexOf('tab') === 0 && hit.length <= 5) {
        var ti = parseInt(hit.slice(3), 10);
        if (!(ti >= 0 && ti < LEAGUES.length) || s.tab === ti) return false;
        // The list under the league tabs slides toward the league picked.
        viewSlide(env, ti > s.tab ? 1 : -1,
          { y: uiHeaderHeight(env) + leagueTabsH(env) });
        s.tab = ti;
        fetchLeague(env, false);
        return true;
      }

      if (hit && hit.indexOf('match_') === 0) {
        var targets = env.cache('matchTargets') || {};
        var t = targets[hit.slice(6)];
        if (!t) return false;
        env.navigate('app.matchdetail@full()', { league: t.league, event: t.event, title: t.title });
        return true;
      }

      return pageListInput(env, { stateKey: 'scroll_' + LEAGUES[s.tab].id });
    });
  },

  // Retained tree (uiTreeMode): header, the league tabs, then a message
  // card or the paged match list (ui.pageList) with an optional stale-data
  // line. Without a layer engine render() paints the same tree.
  layout: function(env) { return uiTreeMode(env) ? soccerTree(env) : null; },

  render: function(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, soccerTree(env));
  },

  destroy: function(env) { env.cancelTimers(); }
};

// A card from y 0 under the header (untranslated, so fractional geometry
// rounds as render() always did), filled white from `top` down so text
// antialiases onto paper.
function soccerCard(key, top, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: 0, y: 0, w: w, h: h, origin: 'widget', zones: true, deps: deps,
    transition: _UI_CUT,
    draw: function(c) {
      c.setColor(THEME.bg);
      c.fillRect(0, Math.floor(top), w, h - Math.floor(top));
      c.setColor(THEME.ink);
      draw(c);
    }
  }).enter({ opacity: 1, scale: 1 });
}

// League tabs: joined keys like drawSegmented, but each key as wide as its
// label (bold, the selected look) plus an even share of the spare width.
// Equal fifths ran "World Cup" into its key's edges on a 420 dpi phone while
// "EPL" sat in a wide empty key. Steps the size down from FONT.small only
// when even the label-sized keys do not fit.
function drawLeagueTabs(ctx, env, labels, x, y, w, h, selected) {
  var n = labels.length, lwd = uiLine(env, 2), size = FONT.small, tws = [], sum = 0;
  for (; ; size--) {
    ctx.setFont(size, 'bold');
    tws = []; sum = 0;
    for (var i = 0; i < n; i++) { tws.push(Math.ceil(ctx.measureText(labels[i]).width) + GAP * 2 + 2); sum += tws[i]; }
    if (sum <= w || size <= FONT.tiny) break;
  }
  var extra = Math.max(0, Math.floor((w - sum) / n)), kx = x;
  for (var k = 0; k < n; k++) {
    var kw = k === n - 1 ? (x + w - kx) : tws[k] + extra + lwd;
    drawKey(ctx, env, labels[k], kx, y, kw, h, 'tab' + k, { on: k === selected, size: size, exact: true });
    kx += kw - lwd;
  }
}

// The league tab row's height (layout and the tab slide's band).
function leagueTabsH(env) { return uiTouchSize(env, 44, { min: 40, max: 72 }); }

function soccerTree(env) {
  var s = env.state;
  var w = env.w, h = env.h;
  var hdr = ui.header(env, 'Soccer');
  var y = uiHeaderHeight(env);
  var pressed = (env.input || {}).pressed || null;

  // League tabs: one joined segmented row (round 4), ids tab0..tabN.
  var tabsY = y;
  var tabH = leagueTabsH(env);
  var labels = [];
  for (var i = 0; i < LEAGUES.length; i++) labels.push(LEAGUES[i].label);
  var tabs = soccerCard('tabs', tabsY, w, Math.ceil(tabsY + tabH), [w, tabsY, tabH, s.tab, pressed], function(ctx) {
    drawLeagueTabs(ctx, env, labels, PAD, tabsY, w - PAD * 2, tabH, s.tab);
  });

  var lg = LEAGUES[s.tab].id;
  var d = s.data[lg];
  var listY = tabsY + tabH + GAP * 2;
  var kids = [hdr, tabs];
  // Body cards sit above the tabs card (they overlap it from y 0).
  function msg(draw) {
    kids.push(soccerCard('msg', tabsY + tabH, w, h, [w, h, listY, lg, _gen], draw));
    return ui.zstack({ key: 'soccer' }, kids);
  }

  if (!d) {
    fetchLeague(env, false);
    return msg(function(ctx) {
      ctx.setFont(FONT.body);
      ctx.fillText('Loading...', PAD, listY);
    });
  }
  // An error with nothing cached is the whole screen; with cached matches it
  // is one line above them.
  // A state saved by an older build may hold the raw "curl exit N" text.
  if (d.error && /curl exit/.test(d.error)) d = Object.assign({}, d, { error: NET_OFFLINE_MSG });
  if (d.error && !(d.matches && d.matches.length)) {
    return msg(function(ctx) {
      ctx.setFont(FONT.body);
      // One human line; the raw transport text (d.errorDetail) is env.log only.
      ctx.fillText(d.error, PAD, listY);
    });
  }
  if (d.error) {
    var errY = listY;
    kids.push(soccerCard('err', errY, w, Math.ceil(errY + FONT.small * 2), [w, errY, d.error], function(ctx) {
      ctx.setFont(FONT.small);
      ctx.fillText(d.error + ' - showing last update', PAD, errY);
    }));
    listY += uiMeasureText(env, 'M', FONT.small).height + GAP;
  }
  var rowH = uiTouchSize(env, 74, { min: 72, max: 128 });
  var listH = h - listY - GAP;
  var visibleRows = Math.max(1, Math.floor(listH / rowH));
  var matches = fillWithPast(d, visibleRows);
  if (matches.length === 0) {
    return msg(function(ctx) {
      ctx.setFont(FONT.body);
      ctx.fillText('No matches in the last 3 weeks or next 6.', PAD, listY);
    });
  }

  // trigger refresh check each frame
  fetchLeague(env, false);

  // onInput cannot rebuild the fetched match list, so hand it the targets.
  var matchTargets = {};
  for (var mi = 0; mi < matches.length; mi++) {
    var mt = matches[mi];
    if (!mt.id) continue;
    matchTargets[String(mi)] = {
      league: lg,
      event: mt.id,
      title: lg === 'fifa.world'
        ? ((mt.home ? mt.home.abbr : '') + ' vs ' + (mt.away ? mt.away.abbr : ''))
        : ((mt.away ? mt.away.abbr : '') + ' at ' + (mt.home ? mt.home.abbr : ''))
    };
  }
  env.cache('matchTargets', matchTargets);

  kids.push(ui.pageList(env, {
    items: matches,
    y: listY,
    h: listH,
    rowH: rowH,
    stateKey: 'scroll_' + lg,
    version: [_gen, lg, clockUses24h(env)],
    renderItem: function(idx, x, ry, iw, ctx) {
      var m = matches[idx];
      var rowId = 'match_' + idx;
      env.hitZone(x, ry, iw, rowH, rowId);
      // status badge column (left). Its width was a fixed 104px, so at Kindle
      // scale the kickoff time ran straight into the team names; measure the
      // widest thing the column can hold instead.
      var live = m.state === 'in';
      ctx.setFont(FONT.small);
      ctx.setColor(THEME.ink);
      var badgeH = ctx.measureText('Mg').height;
      var badgeW = Math.max(ctx.measureText('Mmm 00').width, ctx.measureText('00:00pm').width);
      if (m.state === 'pre') {
        ctx.fillText(shortDate(m.date), x, ry + Math.floor(rowH / 2) - badgeH - 2);
        ctx.fillText(kickoff(m.date, env), x, ry + Math.floor(rowH / 2) + 2);
      } else {
        var badge = live ? (m.detail || 'Live') : shortDate(m.date);
        var dotR = uiPx(env, 4);
        if (live) ctx.fillCircle(x + dotR, ry + rowH / 2, dotR);
        var badgeX = x + (live ? dotR * 2 + GAP : 0);
        ctx.fillText(badge, badgeX, ry + Math.floor((rowH - badgeH) / 2));
      }

      var colX = x + badgeW + GAP * 2;
      var scoreX = x + iw;
      // home row
      ctx.setFont(FONT.body);
      var homeName = m.home ? m.home.name : '?';
      var awayName = m.away ? m.away.name : '?';
      var hs = m.home ? String(m.home.score) : '';
      var as = m.away ? String(m.away.score) : '';
      var lineH = textHeight(ctx);
      var pairH = lineH * 2 + GAP;
      var y1 = ry + Math.floor((rowH - pairH) / 2), y2 = y1 + lineH + GAP;
      ctx.setFont(FONT.title, 'bold');
      var nameMaxW = scoreX - colX - ctx.measureText('00').width - GAP * 2;
      ctx.setFont(FONT.body);
      ctx.setColor(THEME.ink);
      ctx.fillText(truncateText(ctx, homeName, nameMaxW), colX, y1);
      ctx.fillText(truncateText(ctx, awayName, nameMaxW), colX, y2);
      // scores (only for in/post): bold, the row's key number
      if (m.state !== 'pre') {
        ctx.setFont(FONT.title, 'bold');
        var dy = Math.floor((textHeight(ctx) - lineH) / 2);
        var hw = ctx.measureText(hs).width;
        var aw = ctx.measureText(as).width;
        ctx.fillText(hs, scoreX - hw, y1 - dy);
        ctx.fillText(as, scoreX - aw, y2 - dy);
      }
      // separator: a light hairline between rows (decoration only)
      ctx.setColor('#cccccc');
      ctx.fillRect(x, ry + rowH - uiLine(env, 1), iw, uiLine(env, 1));
      ctx.setColor(THEME.ink);
    }
  }));
  return ui.zstack({ key: 'soccer' }, kids);
}
