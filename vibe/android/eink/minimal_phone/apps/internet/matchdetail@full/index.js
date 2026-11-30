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
    leaders: json && json.leaders || [],
    boxscore: json && json.boxscore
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
  var labelW = ctx.measureText('Kickoff').width + GAP * 2;
  ctx.fillText(label, x, y + 1);
  var lx = x + labelW;
  ctx.setFont(FONT.body);
  ctx.fillText(truncateText(ctx, value, w - labelW), lx, y);
  return y + FONT.body + GAP;
}

// Round 4: a one-rule separator with GAP air on both sides -> y below it.
function ruleAt(ctx, x, y, w) {
  ctx.fillRect(x, y, w, RULE);
  return y + RULE + GAP * 2;
}

// Display spelling for a timeline label: initialisms (YC, RC, HT, FT, VAR,
// OG) stay as-is; words are sentence case, never capitals (round 4).
function labelText(label) {
  if (label === 'PEN') return 'Pen';
  if (!label || label.length <= 3) return label || '';
  return label.charAt(0) + label.slice(1).toLowerCase();
}

function matchupName(home, away, league) {
  if (league === 'fifa.world') return teamName(home) + ' vs ' + teamName(away);
  return teamName(away) + ' at ' + teamName(home);
}

function drawCompactInfo(ctx, d, x, y, w) {
  var venue = '';
  if (d.venue) {
    venue = d.venue.shortName || d.venue.fullName || '';
  }
  var tv = d.broadcasts && d.broadcasts[0] && d.broadcasts[0].media && d.broadcasts[0].media.shortName || '';
  var info = d.status || kickoff(d.date);
  if (venue) info += '  |  ' + venue;
  if (tv) info += '  |  ' + tv;
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, info, w), x, y);
  return ruleAt(ctx, x, y + FONT.small + GAP, w);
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

function eventMinute(e) {
  var clk = e && e.clock;
  var v = clk && (clk.displayValue || clk.value);
  if (v == null && e && e.displayTime) v = e.displayTime;
  if (v == null) return '';
  v = String(v);
  var m = v.match(/(\d+)/);
  return m ? m[1] + "'" : v;
}

function eventRank(e) {
  var m = eventMinute(e).match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

function teamId(c) {
  return c && c.team && (c.team.id || c.team.uid || c.team.abbreviation || c.team.displayName) || '';
}

function eventSide(e, home, away) {
  var t = e && e.team;
  if (!t) return 'mid';
  var id = t.id || t.uid || t.abbreviation || t.displayName || '';
  if (id && id === teamId(home)) return 'home';
  if (id && id === teamId(away)) return 'away';
  if (t.abbreviation && home && home.team && t.abbreviation === home.team.abbreviation) return 'home';
  if (t.abbreviation && away && away.team && t.abbreviation === away.team.abbreviation) return 'away';
  if (t.displayName && home && home.team && t.displayName === home.team.displayName) return 'home';
  if (t.displayName && away && away.team && t.displayName === away.team.displayName) return 'away';
  return 'mid';
}

function shortEventLabel(e) {
  var typ = e && e.type && (e.type.text || e.type.description || e.type.name) || '';
  var txt = e && e.text || '';
  var raw = (typ + ' ' + txt).toLowerCase();
  if (/red card/.test(raw)) return 'RC';
  if (/yellow card/.test(raw)) return 'YC';
  if (/own goal/.test(raw)) return 'OG';
  if (/penalty/.test(raw) && /goal|scored|made|converted/.test(raw)) return 'PEN';
  if (/goal/.test(raw) || (e && e.scoringPlay)) return 'GOAL';
  if (/halftime|half time/.test(raw)) return 'HT';
  if (/full.?time|end of match/.test(raw)) return 'FT';
  if (/var/.test(raw)) return 'VAR';
  return typ ? typ.replace(/ Soccer$/i, '').slice(0, 8).toUpperCase() : 'EVENT';
}

function athleteName(ath) {
  return ath && (ath.shortName || ath.displayName || ath.fullName) || '';
}

function eventAthlete(e) {
  var name = athleteName(e && e.athlete);
  if (name) return name;
  var ps = e && e.participants || [];
  for (var i = 0; i < ps.length; i++) {
    name = athleteName(ps[i] && ps[i].athlete);
    if (name) return name;
  }
  return '';
}

function cleanEventFallback(txt, label) {
  txt = String(txt || '').replace(/\s+/g, ' ').trim();
  if (!txt) return '';
  txt = txt
    .replace(/^(yellow card|red card|goal|own goal|penalty|var|substitution)[\s:,-]*/i, '')
    .replace(/^(argentina|spain|france|england|paraguay|turkiye|türkiye|united states|australia)[\s.:-]*/i, '');

  if (label === 'YC' || label === 'RC') {
    txt = txt.replace(/\s+is shown the\s+(yellow|red)\s+card.*$/i, '');
  } else if (label === 'GOAL' || label === 'PEN' || label === 'OG') {
    txt = txt.replace(/^goal!\s*/i, '').replace(/^[^.]*\.\s*/, '');
    txt = txt.replace(/\s+(scores|converts|right footed shot|left footed shot|header).*$/i, '');
  } else if (label === 'VAR') {
    txt = txt.replace(/^var decision[:\s-]*/i, '');
  }

  txt = txt.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return txt;
}

function eventPlayer(e) {
  var label = shortEventLabel(e);
  if (label === 'HT' || label === 'FT' || label === 'VAR') return '';
  var structured = eventAthlete(e);
  if (structured) return structured;
  var txt = cleanEventFallback(e && e.text, label);
  var parts = txt.split(' - ');
  if (parts.length > 1) txt = parts[0];
  return txt || '';
}

function eventSideFromText(e, home, away) {
  var txt = String(e && e.text || '').toLowerCase();
  if (!txt) return 'mid';
  var hn = String(teamName(home)).toLowerCase();
  var an = String(teamName(away)).toLowerCase();
  var ha = String(teamAbbr(home)).toLowerCase();
  var aa = String(teamAbbr(away)).toLowerCase();
  if ((hn && txt.indexOf(hn) >= 0) || (ha && txt.indexOf('(' + ha + ')') >= 0)) return 'home';
  if ((an && txt.indexOf(an) >= 0) || (aa && txt.indexOf('(' + aa + ')') >= 0)) return 'away';
  return 'mid';
}

function eventIsMajor(e) {
  var typ = e.type && e.type.text || '';
  var raw = ((e.text || '') + ' ' + typ).toLowerCase();
  return !!(e.scoringPlay || /goal|card|penalty|halftime|half time|full.?time|var/.test(raw));
}

function eventIsFallback(e) {
  var typ = e.type && e.type.text || '';
  var raw = ((e.text || '') + ' ' + typ).toLowerCase();
  return /substitution|delay/.test(raw);
}

function timelineEvents(events, home, away) {
  var out = [];
  var fallback = [];
  var seen = {};
  function add(e, target) {
    var label = shortEventLabel(e);
    var player = eventPlayer(e);
    var side = eventSide(e, home, away);
    if (side === 'mid' && label !== 'HT' && label !== 'FT' && label !== 'VAR') {
      side = eventSideFromText(e, home, away);
    }
    var key = eventMinute(e) + '|' + label + '|' + side + '|' + player;
    if (seen[key]) return;
    seen[key] = true;
    target.push({
      minute: eventMinute(e),
      rank: eventRank(e),
      side: side,
      label: label,
      player: player,
      text: eventText(e)
    });
  }
  for (var i = 0; i < events.length; i++) {
    var e = events[i];
    if (eventIsMajor(e)) add(e, out);
    else if (eventIsFallback(e)) add(e, fallback);
  }
  if (!out.length) {
    for (var f = 0; f < fallback.length; f++) out.push(fallback[f]);
  }
  out.sort(function(a, b) { return a.rank - b.rank; });
  return out;
}

function drawTimelineEvent(ctx, ev, x, y, w, rowH) {
  var midX = x + Math.floor(w / 2);
  var cy = y + Math.floor(rowH / 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.drawLine(midX, y, midX, y + rowH);

  ctx.setFont(FONT.small, 'bold');
  var badgeW = ctx.measureText("90+9'").width + GAP;
  var badgeH = textHeight(ctx) + GAP;
  // Whole pixels: the row is painted into a page canvas, whose transform
  // rounds fractional edges where a plain frame truncated them.
  ctx.fillRect(Math.floor(midX - badgeW / 2), cy - Math.floor(badgeH / 2), Math.floor(badgeW), Math.floor(badgeH));
  ctx.setColor('#FFFFFF');
  var min = ev.minute || '--';
  var mm = ctx.measureText(min);
  ctx.fillText(min, midX - Math.floor(mm.width / 2), cy - Math.floor(mm.height / 2));

  ctx.setColor('#000000');
  var leftX = x;
  var rightX = Math.floor(midX + badgeW / 2 + GAP);
  var colW = Math.floor((w - badgeW - GAP * 2) / 2);
  var lbl = labelText(ev.label);
  var text = ev.player ? (lbl + '  ' + ev.player) : lbl;
  var tx = ev.side === 'home' ? leftX : rightX;
  if (ev.side === 'mid') tx = rightX;
  var goal = ev.label === 'GOAL' || ev.label === 'PEN';
  ctx.setFont(goal ? FONT.body : FONT.small, goal ? 'bold' : undefined);
  ctx.fillText(truncateText(ctx, text, colW), tx, cy - Math.floor(ctx.measureText(text).height / 2));
  ctx.setFont(FONT.small);
  ctx.setLineWidth(1);
  ctx.drawLine(x, y + rowH - 1, x + w, y + rowH - 1);
}

function drawTimeline(ctx, env, events, home, away, x, y, w, h, live) {
  var topY = y;
  y = sectionLabel(ctx, env, live ? 'Live timeline' : 'Timeline', y, { x: x, w: w });

  var homeLabel = teamAbbr(home) || teamName(home);
  var awayLabel = teamAbbr(away) || teamName(away);
  var midX = x + Math.floor(w / 2);
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, homeLabel, w / 2 - 36), x, y);
  var aw = ctx.measureText(awayLabel).width;
  ctx.fillText(truncateText(ctx, awayLabel, w / 2 - 36), x + w - Math.min(aw, w / 2 - 36), y);
  y = ruleAt(ctx, x, y + FONT.small + GAP / 2, w) - GAP;

  if (!events.length) {
    ctx.setFont(FONT.small);
    ctx.fillText('No major events yet.', x, y + GAP);
    return;
  }

  var rowH = FONT.body + GAP * 3;
  if (live) {
    var latest = events[events.length - 1];
    ctx.setFont(FONT.small);
    ctx.fillText('Latest', x, y);
    drawTimelineEvent(ctx, latest, x, y + FONT.small + GAP / 2, w, rowH);
    y += FONT.small + GAP / 2 + rowH + GAP;
  }

  var listEvents = live && events.length > 1 ? events.slice(0, events.length - 1) : events;
  if (!listEvents.length) return;

  var listH = Math.max(rowH, h - (y - topY));
  ctx.drawLine(midX, y, midX, y + listH);
  var displayEvents = live ? listEvents.slice().reverse() : listEvents;
  // The paged list itself is a ui.pageList in the tree (matchTree); its
  // first row on each page draws the centre line down the band.
  return { y: y, h: listH, rowH: rowH, midX: midX, x: x, w: w, live: live,
           listEvents: listEvents, displayEvents: displayEvents };
}

function boxTeams(box) {
  if (!box) return [];
  if (box.teams) return box.teams;
  if (box[0] && box[0].statistics) return box;
  return [];
}

function statValue(team, names) {
  var stats = team && team.statistics || [];
  for (var n = 0; n < names.length; n++) {
    for (var i = 0; i < stats.length; i++) {
      if (stats[i].name === names[n]) return stats[i].displayValue;
    }
  }
  return '';
}

function statNumber(v) {
  if (v == null || v === '') return null;
  var n = parseFloat(String(v).replace('%', ''));
  return isNaN(n) ? null : n;
}

function pctText(v) {
  if (v == null || v === '') return '';
  var n = statNumber(v);
  if (n == null) return String(v);
  if (n > 0 && n <= 1) n = n * 100;
  return Math.round(n) + '%';
}

function teamBox(box, side, compTeam) {
  var teams = boxTeams(box);
  for (var i = 0; i < teams.length; i++) {
    if (teams[i].homeAway === side) return teams[i];
  }
  var want = teamId(compTeam);
  for (var j = 0; j < teams.length; j++) {
    if (teamId(teams[j]) === want) return teams[j];
  }
  return null;
}

function statRows(box, home, away) {
  var hb = teamBox(box, 'home', home);
  var ab = teamBox(box, 'away', away);
  if (!hb || !ab) return [];
  if (!(hb.statistics && hb.statistics.length) && !(ab.statistics && ab.statistics.length)) return [];
  var rows = [
    { label: 'Shots', names: ['totalShots'] },
    { label: 'On target', names: ['shotsOnTarget'] },
    { label: 'Possession', names: ['possessionPct'], pct: true },
    { label: 'Passes', names: ['totalPasses'] },
    { label: 'Pass acc', names: ['passPct'], pct: true },
    { label: 'Corners', names: ['wonCorners'] }
  ];
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var l = statValue(hb, rows[i].names);
    var r = statValue(ab, rows[i].names);
    if (l === '' && r === '') continue;
    out.push({
      label: rows[i].label,
      left: rows[i].pct ? pctText(l) : l,
      right: rows[i].pct ? pctText(r) : r,
      ln: statNumber(l),
      rn: statNumber(r)
    });
  }
  return out;
}

function drawStats(ctx, env, box, home, away, x, y, w) {
  var rows = statRows(box, home, away);
  if (!rows.length) return y;

  y = sectionLabel(ctx, env, 'Match stats', y, { x: x, w: w });

  ctx.setFont(FONT.small);
  var valueW = ctx.measureText('100%').width + GAP;
  var labelW = ctx.measureText('Possession').width + GAP * 2;
  var barH = uiPx(env, 4);
  var rowH = FONT.small + barH + GAP + GAP / 2;
  var barX = x + valueW + GAP;
  var barW = w - valueW * 2 - GAP * 2;
  var midX = barX + Math.floor(barW / 2);
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    ctx.setFont(FONT.small, 'bold');
    ctx.fillText(String(r.left), x, y);
    var rw = ctx.measureText(String(r.right)).width;
    ctx.fillText(String(r.right), x + w - rw, y);

    ctx.setFont(FONT.small);
    var lm = ctx.measureText(r.label);
    ctx.fillText(r.label, midX - Math.floor(lm.width / 2), y);

    var ln = r.ln == null ? 0 : r.ln;
    var rn = r.rn == null ? 0 : r.rn;
    var total = Math.max(1, ln + rn);
    var leftW = Math.floor((barW - labelW) * (ln / total));
    var rightW = Math.floor((barW - labelW) * (rn / total));
    var by = y + FONT.small + uiPx(env, 3);
    var leftBarX = midX - Math.floor(labelW / 2) - leftW;
    var rightBarX = midX + Math.floor(labelW / 2);
    ctx.fillRect(leftBarX, by, leftW, barH);
    ctx.strokeRect(rightBarX, by, rightW, barH);
    y += rowH;
  }

  return ruleAt(ctx, x, y, w);
}

function rowByLabel(rows, label) {
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].label === label) return rows[i];
  }
  return null;
}

function statPair(row) {
  if (!row) return '--';
  return row.left + '-' + row.right;
}

function drawCompactStats(ctx, box, home, away, x, y, w) {
  var rows = statRows(box, home, away);
  if (!rows.length) return y;
  var shots = rowByLabel(rows, 'Shots');
  var onTarget = rowByLabel(rows, 'On target');
  var poss = rowByLabel(rows, 'Possession');
  var passes = rowByLabel(rows, 'Passes');
  var passAcc = rowByLabel(rows, 'Pass acc');
  var corners = rowByLabel(rows, 'Corners');
  var lines = [
    'Shots ' + statPair(shots) + '   On target ' + statPair(onTarget) + '   Poss ' + statPair(poss),
    'Passes ' + statPair(passes) + '   Acc ' + statPair(passAcc) + '   Corners ' + statPair(corners)
  ];
  ctx.setFont(FONT.small);
  for (var i = 0; i < lines.length; i++) {
    centerText(ctx, truncateText(ctx, lines[i], w), y, x + w);
    y += FONT.small + GAP;
  }
  return ruleAt(ctx, x, y, w);
}

module.exports = {
  init: function(env) {
    initState(env, { timelineScroll: 0 });
  },

  // Input lives here; render() is draw-only.
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      return pageListInput(env, { stateKey: 'timelineScroll' }).changed;
    });
  },

  // Retained tree (uiTreeMode): header, one card for the match summary and
  // the timeline head (or a message), and the timeline as a ui.pageList.
  // Without a layer engine render() paints the same tree.
  layout: function(env) { return uiTreeMode(env) ? matchTree(env) : null; },

  render: function(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, matchTree(env));
  },

  destroy: function(env) { env.cancelTimers(); }
};

// A ctx that measures and draws nothing: matchTree runs drawMatch through it
// to learn where the timeline list lands before any card is painted.
var _DRAW_NOOPS = ['setColor', 'setAlpha', 'setLineWidth', 'fillText', 'fillRect', 'strokeRect',
                   'fillRoundRect', 'drawLine', 'fillCircle', 'drawCircle', 'clip', 'unclip',
                   'fillPolygon', 'save', 'restore', 'translate'];
function dryCtx(mc) {
  var o = {};
  for (var i = 0; i < _DRAW_NOOPS.length; i++) o[_DRAW_NOOPS[i]] = function() {};
  o.setFont = function(size, face) { mc.setFont(size, face); };
  o.measureText = function(t) { return mc.measureText(t); };
  return o;
}

// The match summary, from y down: score block, info lines or compact info,
// stats, then the timeline head or the top players. -> the timeline list
// geometry (drawTimeline's), or null when there is no list.
function drawMatch(ctx, env, d, league, y) {
  var W = env.w, H = env.h;
  var x = PAD, w = W - PAD * 2;
  var home = d.home, away = d.away;
  var status = d.status || kickoff(d.date);

  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  centerText(ctx, d.league || league, y, W);
  y += FONT.small + GAP;

  ctx.setFont(FONT.hero, 'bold');
  var sc = score(home) + ' - ' + score(away);
  if (d.state === 'pre') sc = 'vs';
  centerText(ctx, sc, y, W);
  var scoreH = ctx.measureText(sc).height;

  ctx.setFont(FONT.body);
  var hy = y + Math.floor((scoreH - FONT.body) / 2);
  ctx.fillText(truncateText(ctx, teamAbbr(home) || teamName(home), 120), x, hy);
  var aw = ctx.measureText(teamAbbr(away) || teamName(away)).width;
  ctx.fillText(truncateText(ctx, teamAbbr(away) || teamName(away), 120), W - PAD - Math.min(120, aw), hy);
  y += scoreH + GAP;

  ctx.setFont(FONT.title, 'bold');
  var names = matchupName(home, away, league);
  centerText(ctx, truncateText(ctx, names, w), y, W);
  y += FONT.title + GAP;

  var events = timelineEvents(d.keyEvents, home, away);
  var compactMatch = d.state === 'in' || (league === 'fifa.world' && events.length);
  y = ruleAt(ctx, x, y, w);

  if (compactMatch) {
    y = drawCompactInfo(ctx, d, x, y, w);
    y = drawCompactStats(ctx, d.boxscore, home, away, x, y, w);
  } else {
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

    y = ruleAt(ctx, x, y, w);

    y = drawStats(ctx, env, d.boxscore, home, away, x, y, w);
  }

  if (events.length || d.state === 'in') {
    return drawTimeline(ctx, env, events, home, away, x, y, w, H - y - PAD, d.state === 'in') || null;
  }
  y = sectionLabel(ctx, env, 'Top players', y, { x: x, w: w });
  ctx.setFont(FONT.small);
  for (var li = 0; li < d.leaders.length && y < H - PAD; li++) {
    var t = d.leaders[li].team && d.leaders[li].team.abbreviation || '';
    var leaders = d.leaders[li].leaders || [];
    for (var lj = 0; lj < leaders.length && y < H - PAD; lj++) {
      var top = leaders[lj].leaders && leaders[lj].leaders[0];
      if (!top || !top.athlete) continue;
      var stat = top.mainStat ? (top.mainStat.value + ' ' + top.mainStat.label) : top.displayValue;
      ctx.fillText(truncateText(ctx, t + '  ' + leaders[lj].displayName + ': ' + top.athlete.shortName + '  ' + stat, w), x, y);
      y += FONT.small + GAP;
      break;
    }
  }
  return null;
}

function matchTree(env) {
  var p = env.params || {};
  var league = p.league || 'fifa.world';
  var eventId = p.event || p.eventId || p.id || '';
  var W = env.w, H = env.h;

  fetchDetail(env, league, eventId);
  var key = league + ':' + eventId;
  var box = env.cache(key);
  var title = p.title || 'Match';
  var hdr = ui.header(env, title);
  var y = uiHeaderHeight(env);

  // Cards start at y 0 under the header (untranslated, so fractional
  // geometry rounds as render() always did) and are white from y down.
  function card(k, deps, draw) {
    return ui.canvas({
      key: k, x: 0, y: 0, w: W, h: H, origin: 'widget', deps: deps, transition: _UI_CUT,
      draw: function(c) {
        c.setColor('#FFFFFF');
        c.fillRect(0, Math.floor(y), W, H - Math.floor(y));
        c.setColor('#000000');
        draw(c);
      }
    }).enter({ opacity: 1, scale: 1 });
  }

  var msg = !eventId ? 'No match selected'
          : !box || (!box.json && !box.error) ? 'Loading match...'
          : box.error ? 'Error: ' + box.error : null;
  if (msg) {
    return ui.zstack({ key: 'match' }, [hdr, card('msg', [W, H, y, msg], function(c) {
      c.setFont(FONT.body);
      centerText(c, msg, y + GAP * 2, W);
    })]);
  }

  var d = summaryData(box.json);
  var mc = env._ctx;
  mc.save();
  var list = drawMatch(dryCtx(mc), env, d, league, y);
  mc.restore();
  if (d.state === 'in') env.timer(15000);

  var gen = [key, box.fetchedAt || 0];
  var kids = [hdr, card('summary', [W, H, y, gen], function(c) { drawMatch(c, env, d, league, y); })];
  if (list) {
    var perPage = Math.max(1, Math.floor(list.h / list.rowH));
    kids.push(ui.pageList(env, {
      items: list.displayEvents,
      y: list.y,
      h: list.h,
      rowH: list.rowH,
      stateKey: 'timelineScroll',
      version: gen,
      renderItem: function(idx, rx, ry, rw, ctx) {
        // The centre line runs down the whole band, under the rows.
        if (idx % perPage === 0) ctx.drawLine(list.midX, Math.floor(list.y), list.midX, Math.floor(list.y + list.h));
        var real = list.live ? (list.listEvents.length - 1 - idx) : idx;
        drawTimelineEvent(ctx, list.listEvents[real], list.x, ry, list.w, list.rowH);
      }
    }));
  }
  return ui.zstack({ key: 'match' }, kids);
}
