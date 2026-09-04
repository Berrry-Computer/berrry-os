// app.soccer@full — live soccer scores via ESPN's keyless scoreboard API.
// Data: https://site.api.espn.com/apis/site/v2/sports/soccer/<league>/scoreboard
// Live matches refresh on a 30s timer; scheduled/finished on 5min.

var LEAGUES = [
  { id: 'fifa.world',   label: 'World Cup' },
  { id: 'eng.1',        label: 'EPL' },
  { id: 'uefa.champions', label: 'UCL' },
  { id: 'esp.1',        label: 'La Liga' },
  { id: 'usa.1',        label: 'MLS' }
];

var _inflight = {};
var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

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
    return;
  }
  _inflight[lg] = true;
  var url = 'https://site.api.espn.com/apis/site/v2/sports/soccer/' + lg + '/scoreboard';
  var boardUrl = url + '?dates=' + upcomingDates();
  env.http(boardUrl, {}, function(res) {
    _inflight[lg] = false;
    if (res.error || !res.json) {
      // Keep whatever we already had: stale scores beat an error screen, and on
      // a tethered Kindle "curl exit 6" is the normal state, not a fault.
      var prev = s.data[lg] || {};
      var raw = netErrorDetail(res);
      if (raw) env.log('soccer: ' + lg + ' fetch failed: ' + raw);
      prev.error = isNetError(res) ? netErrorText(res, env) : 'Scores unavailable';
      prev.errorDetail = raw;
      prev.fetchedAt = now;
      s.data[lg] = prev;
      return;
    }
    var parsed = parseMatches(res.json);
    var cur = s.data[lg] || {};
    s.data[lg] = { matches: sortMatches(parsed.matches), pastMatches: cur.pastMatches || [], hasLive: parsed.hasLive, fetchedAt: Date.now(), error: null, errorDetail: null };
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
  });
}

function kickoff(iso) {
  if (!iso) return '';
  var dt = new Date(iso);
  var h = dt.getHours(), m = dt.getMinutes();
  var ap = h >= 12 ? 'pm' : 'am';
  var h12 = h % 12; if (h12 === 0) h12 = 12;
  return h12 + ':' + pad2(m) + ap;
}

module.exports = {
  init: function(env) {
    initState(env, { tab: 0, data: {} });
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

  render: function(ctx, env) {
    var s = env.state;
    var w = env.w, h = env.h;
    ctx.clear('#ffffff');

    var y = drawHeader(ctx, env, 'Soccer');

    // League tabs
    var tabsY = y + 6;
    var tabH = uiTouchSize(env, 34, { min: 34, max: 64 });
    var n = LEAGUES.length;
    var tw = (w - PAD * 2) / n;
    for (var i = 0; i < n; i++) {
      var tx = PAD + i * tw;
      var active = i === s.tab;
      if (active) { ctx.setColor('#000000'); ctx.fillRect(tx, tabsY, tw - 4, tabH); }
      else { ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(tx, tabsY, tw - 4, tabH); }
      ctx.setFont(FONT.small);
      ctx.setColor(active ? '#ffffff' : '#000000');
      var lbl = LEAGUES[i].label;
      var mw = ctx.measureText(lbl).width;
      ctx.fillText(lbl, tx + (tw - 4 - mw) / 2, tabsY + (tabH - ctx.measureText('M').height) / 2);
      env.hitZone(tx, tabsY, tw - 4, tabH, 'tab' + i);
    }

    var lg = LEAGUES[s.tab].id;
    var d = s.data[lg];
    var listY = tabsY + tabH + GAP;

    if (!d) {
      ctx.setColor('#000000'); ctx.setFont(FONT.body);
      ctx.fillText('Loading...', PAD, listY + 10);
      fetchLeague(env, false);
      return;
    }
    // An error with nothing cached is the whole screen; with cached matches it
    // is one line above them (drawn below, after the list geometry is known).
    if (d.error && !(d.matches && d.matches.length)) {
      ctx.setColor('#000000'); ctx.setFont(FONT.body);
      ctx.fillText(d.error, PAD, listY + 10);
      if (d.errorDetail) {
        ctx.setFont(FONT.small);
        ctx.fillText(d.errorDetail, PAD, listY + 10 + uiSize(30, env, { min: 26, max: 52 }));
      }
      return;
    }
    if (d.error) {
      ctx.setColor('#000000'); ctx.setFont(FONT.small);
      ctx.fillText(d.error + ' - showing last update', PAD, listY);
      listY += ctx.measureText('M').height + GAP;
    }
    var rowH = uiTouchSize(env, 74, { min: 72, max: 128 });
    var listH = h - listY - GAP;
    var visibleRows = Math.max(1, Math.floor(listH / rowH));
    var matches = fillWithPast(d, visibleRows);
    if (matches.length === 0) {
      ctx.setColor('#000000'); ctx.setFont(FONT.body);
      ctx.fillText('No matches scheduled.', PAD, listY + 10);
      return;
    }

    // trigger refresh check each render tick
    fetchLeague(env, false);

    var matchTargets = {};
    pageList(ctx, env, {
      items: matches,
      y: listY,
      h: listH,
      rowH: rowH,
      stateKey: 'scroll_' + lg,
      managed: true,
      renderItem: function(idx, x, ry, iw) {
        var m = matches[idx];
        var rowId = 'match_' + idx;
        env.hitZone(x, ry, iw, rowH, rowId);
        if (m.id) {
          matchTargets[String(idx)] = {
            league: lg,
            event: m.id,
            title: lg === 'fifa.world'
              ? ((m.home ? m.home.abbr : '') + ' vs ' + (m.away ? m.away.abbr : ''))
              : ((m.away ? m.away.abbr : '') + ' at ' + (m.home ? m.home.abbr : ''))
          };
        }
        // status badge column (left). Its width was a fixed 104px, so at Kindle
        // scale the kickoff time ran straight into the team names; measure the
        // widest thing the column can hold instead.
        var live = m.state === 'in';
        ctx.setFont(FONT.small);
        ctx.setColor('#000000');
        var badgeH = ctx.measureText('Mg').height;
        var badgeW = Math.max(ctx.measureText('Mmm 00').width, ctx.measureText('00:00pm').width);
        if (m.state === 'pre') {
          ctx.fillText(shortDate(m.date), x + 4, ry + Math.floor(rowH / 2) - badgeH - 2);
          ctx.fillText(kickoff(m.date), x + 4, ry + Math.floor(rowH / 2) + 2);
        } else {
          var badge = live ? (m.detail || 'LIVE') : shortDate(m.date);
          if (live) ctx.fillCircle(x + 6, ry + rowH / 2, 4);
          var badgeX = x + (live ? 16 : 4);
          ctx.fillText(badge, badgeX, ry + Math.floor((rowH - badgeH) / 2));
        }

        var colX = x + 4 + badgeW + GAP;
        var scoreX = x + iw - 8;
        // home row
        ctx.setFont(FONT.body);
        var homeName = m.home ? m.home.name : '?';
        var awayName = m.away ? m.away.name : '?';
        var hs = m.home ? String(m.home.score) : '';
        var as = m.away ? String(m.away.score) : '';
        var nameMaxW = scoreX - colX - 34;
        ctx.setColor('#000000');
        ctx.fillText(truncateText(ctx, homeName, nameMaxW), colX, ry + 12);
        ctx.fillText(truncateText(ctx, awayName, nameMaxW), colX, ry + 40);
        // scores (only for in/post)
        if (m.state !== 'pre') {
          ctx.setFont(FONT.title);
          var hw = ctx.measureText(hs).width;
          var aw = ctx.measureText(as).width;
          ctx.fillText(hs, scoreX - hw, ry + 8);
          ctx.fillText(as, scoreX - aw, ry + 36);
        }
        // separator
        ctx.setColor('#cccccc'); ctx.setLineWidth(uiControlStroke(env));
        ctx.drawLine(x, ry + rowH - 2, x + iw, ry + rowH - 2);
      }
    });
    // onInput cannot rebuild the fetched match list, so hand it the targets.
    env.cache('matchTargets', matchTargets);
  },

  destroy: function(env) { env.cancelTimers(); }
};
