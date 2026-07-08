// app.matchdetail@full — generic ESPN soccer match detail.
// Params: { league: "fifa.world", event: "760510" }

var _inflight = {};

function teamName(c) {
  return (c && c.team && (c.team.shortDisplayName || c.team.displayName || c.team.name)) || '?';
}

function teamAbbr(c) {
  return (c && c.team && c.team.abbreviation) || '';
}

function score(c) {
  if (!c) return '';
  if (c.score != null) return String(c.score);
  return '';
}

function kickoff(iso) {
  if (!iso) return '';
  var dt = new Date(iso);
  var h = dt.getHours(), m = dt.getMinutes();
  var ap = h >= 12 ? 'pm' : 'am';
  var h12 = h % 12; if (h12 === 0) h12 = 12;
  var mon = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][dt.getMonth()];
  return mon + ' ' + dt.getDate() + '  ' + h12 + ':' + pad2(m) + ap;
}

function fetchDetail(env, league, eventId) {
  if (!league || !eventId || _inflight[eventId]) return;
  var key = league + ':' + eventId;
  var d = env.cache(key);
  var now = Date.now();
  if (d && d.fetchedAt && now - d.fetchedAt < 30000) return;
  _inflight[eventId] = true;
  var url = 'https://site.api.espn.com/apis/site/v2/sports/soccer/' + league + '/summary?event=' + eventId;
  env.http(url, {}, function(res) {
    _inflight[eventId] = false;
    if (res.error || !res.json) {
      env.cache(key, { error: res.error || 'API error', fetchedAt: now });
      return;
    }
    env.cache(key, { json: res.json, fetchedAt: Date.now(), error: null });
  });
}

function summaryData(json) {
  var h = (json && json.header) || {};
  var comp = (h.competitions && h.competitions[0]) || {};
  var cs = comp.competitors || [];
  var home = null, away = null;
  for (var i = 0; i < cs.length; i++) {
    if (cs[i].homeAway === 'home') home = cs[i];
    else if (cs[i].homeAway === 'away') away = cs[i];
  }
  var st = (comp.status && comp.status.type) || {};
  var venue = json && json.gameInfo && json.gameInfo.venue;
  return {
    league: (h.league && (h.league.shortName || h.league.name)) || '',
    note: h.gameNote || comp.altGameNote || '',
    date: comp.date || '',
    status: st.shortDetail || st.detail || st.description || '',
    state: st.state || '',
    home: home,
    away: away,
    venue: venue,
    broadcasts: comp.broadcasts || [],
    notes: comp.notes || [],
    keyEvents: json && json.keyEvents || [],
    leaders: json && json.leaders || []
  };
}

function broadcastText(bs) {
  var out = [];
  for (var i = 0; i < bs.length && out.length < 3; i++) {
    var n = bs[i].media && bs[i].media.shortName;
    if (n && out.indexOf(n) < 0) out.push(n);
  }
  return out.join('  ');
}

function drawLineText(ctx, label, value, x, y, w) {
  if (!value) return y;
  ctx.setFont(FONT.small);
  ctx.fillText(label, x, y);
  var lx = x + 84;
  ctx.setFont(FONT.body);
  ctx.fillText(truncateText(ctx, value, w - 84), lx, y - 1);
  return y + FONT.body + 8;
}

function eventText(e) {
  var clk = e.clock && e.clock.displayValue;
  var typ = e.type && e.type.text;
  var txt = e.text || typ || '';
  if (e.team && e.team.displayName && txt.indexOf(e.team.displayName) < 0) {
    txt += '  ' + e.team.displayName;
  }
  return (clk ? clk + '  ' : '') + txt;
}

module.exports = {
  render: function(ctx, env) {
    var p = env.params || {};
    var league = p.league || 'fifa.world';
    var eventId = p.event || p.eventId || p.id || '';
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    if (handleBack(env)) return;

    fetchDetail(env, league, eventId);
    var key = league + ':' + eventId;
    var box = env.cache(key);
    var title = p.title || 'Match';
    var y = drawHeader(ctx, env, title);

    if (!eventId) {
      ctx.setColor('#000000'); ctx.setFont(FONT.body);
      centerText(ctx, 'No match selected', y + 40, W);
      return;
    }
    if (!box || (!box.json && !box.error)) {
      ctx.setColor('#000000'); ctx.setFont(FONT.body);
      centerText(ctx, 'Loading match...', y + 40, W);
      return;
    }
    if (box.error) {
      ctx.setColor('#000000'); ctx.setFont(FONT.body);
      centerText(ctx, 'Error: ' + box.error, y + 40, W);
      return;
    }

    var d = summaryData(box.json);
    var x = PAD, w = W - PAD * 2;
    var home = d.home, away = d.away;
    var status = d.status || kickoff(d.date);

    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    centerText(ctx, d.league || league, y, W);
    y += FONT.small + 8;

    ctx.setFont(40);
    var sc = score(home) + ' - ' + score(away);
    if (d.state === 'pre') sc = 'vs';
    centerText(ctx, sc, y, W);
    var scoreH = ctx.measureText(sc).height;

    ctx.setFont(FONT.body);
    var hy = y + Math.floor((scoreH - FONT.body) / 2);
    ctx.fillText(truncateText(ctx, teamAbbr(home) || teamName(home), 120), x, hy);
    var aw = ctx.measureText(teamAbbr(away) || teamName(away)).width;
    ctx.fillText(truncateText(ctx, teamAbbr(away) || teamName(away), 120), W - PAD - Math.min(120, aw), hy);
    y += scoreH + 8;

    ctx.setFont(FONT.title);
    var names = teamName(away) + ' at ' + teamName(home);
    centerText(ctx, truncateText(ctx, names, w), y, W);
    y += FONT.title + 10;

    ctx.setLineWidth(RULE);
    ctx.drawLine(x, y, x + w, y);
    ctx.setLineWidth(1);
    y += 14;

    y = drawLineText(ctx, 'Status', status, x, y, w);
    y = drawLineText(ctx, 'Kickoff', kickoff(d.date), x, y, w);
    if (d.venue) {
      var loc = d.venue.fullName || d.venue.shortName || '';
      var city = d.venue.address && d.venue.address.city;
      if (city) loc += '  ' + city;
      y = drawLineText(ctx, 'Venue', loc, x, y, w);
    }
    y = drawLineText(ctx, 'TV', broadcastText(d.broadcasts), x, y, w);
    if (d.note) y = drawLineText(ctx, 'Note', d.note, x, y, w);
    for (var ni = 0; ni < d.notes.length && ni < 2; ni++) {
      y = drawLineText(ctx, 'Note', d.notes[ni].headline || d.notes[ni].text, x, y, w);
    }

    y += 4;
    ctx.setLineWidth(RULE);
    ctx.drawLine(x, y, x + w, y);
    ctx.setLineWidth(1);
    y += 12;

    var events = [];
    for (var i = 0; i < d.keyEvents.length; i++) {
      var e = d.keyEvents[i];
      if (e.scoringPlay || (e.type && /goal|card|penalty|halftime|full/i.test(e.type.text || ''))) {
        events.push(e);
      }
    }
    ctx.setFont(FONT.body);
    ctx.fillText(events.length ? 'Key events' : 'Top players', x, y);
    y += FONT.body + 8;

    ctx.setFont(FONT.small);
    if (events.length) {
      var start = Math.max(0, events.length - 7);
      for (var ei = start; ei < events.length && y < H - PAD; ei++) {
        ctx.fillText(truncateText(ctx, eventText(events[ei]), w), x, y);
        y += FONT.small + 7;
      }
    } else {
      for (var li = 0; li < d.leaders.length && y < H - PAD; li++) {
        var t = d.leaders[li].team && d.leaders[li].team.abbreviation || '';
        var leaders = d.leaders[li].leaders || [];
        for (var lj = 0; lj < leaders.length && y < H - PAD; lj++) {
          var top = leaders[lj].leaders && leaders[lj].leaders[0];
          if (!top || !top.athlete) continue;
          var stat = top.mainStat ? (top.mainStat.value + ' ' + top.mainStat.label) : top.displayValue;
          ctx.fillText(truncateText(ctx, t + '  ' + leaders[lj].displayName + ': ' + top.athlete.shortName + '  ' + stat, w), x, y);
          y += FONT.small + 7;
          break;
        }
      }
    }

    if (d.state === 'in') env.timer(15000);
  },

  destroy: function(env) { env.cancelTimers(); }
};
