// app.matchvibe@full — in-stadium companion for Paraguay vs Türkiye.
// Tug-of-war momentum bar (two people mash their side), match clock, and a
// GOOOAL button per team that fires a fullscreen celebration.
// LIVE mode polls ESPN's keyless feed (~30s) to auto-fill score + clock and
// auto-celebrate real goals. Tug-of-war + GOOOAL stay manual for fun.
// E-ink: solid fills, fat touch targets, no gradients/anim.

var PAR = { key: 'par', name: 'PARAGUAY', ab: 'PAR' };
var TUR = { key: 'tur', name: 'TURKIYE', ab: 'TUR' };
var FEED = 'https://site.api.espn.com/apis/site/v2/sports/soccer/fifa.world/summary?event=760443';
var POLL_MS = 30000;

module.exports = {
  init: function (env) {
    initState(env, {
      parScore: 0, turScore: 0,
      rope: 50,            // 0=PAR pole, 100=TUR pole, 50=even
      clockMs: 0, running: false, lastTick: 0,
      live: false,
    });
  },

  render: function (ctx, env) {
    var s = env.state;
    var now = Number(env.system.time);  // a Date on the Kindle host; keep state numeric
    var W = env.w, H = env.h;

    // ── timers ──
    if (s.running) {
      if (s.lastTick) s.clockMs += Math.max(0, now - s.lastTick);
      s.lastTick = now;
      env.timer(1000);
    } else {
      s.lastTick = 0;
      if (s.live) env.timer(2000); else env.cancelTimers();
    }

    // ── live poll + auto-celebrate ──
    var ld = null;
    if (s.live) {
      var due = env.cache('liveDue') || 0;
      if (now >= due) { env.cache('liveDue', now + POLL_MS); fetchLive(env); }
      ld = env.cache('live');
      if (ld && ld.ok) {
        var seen = env.cache('liveSeen');
        if (seen) {
          if (ld.par > seen.par) fireCeleb(env, 'par');
          else if (ld.tur > seen.tur) fireCeleb(env, 'tur');
        }
        env.cache('liveSeen', { par: ld.par, tur: ld.tur });
      }
    }
    var liveOk = !!(s.live && ld && ld.ok);
    var parScore = liveOk ? ld.par : s.parScore;
    var turScore = liveOk ? ld.tur : s.turScore;

    // ── celebration overlay (whole screen) ──
    var celebUntil = env.scratch('celebUntil') || 0;
    if (now < celebUntil) {
      var team = env.scratch('celebTeam') === 'tur' ? TUR : PAR;
      ctx.clear('#000000'); ctx.setColor('#FFFFFF');
      ctx.setFont(64); centerW(ctx, 'GOOOAL!', H / 2 - 80, W);
      ctx.setFont(40); centerW(ctx, team.name, H / 2, W);
      ctx.setFont(28); centerW(ctx, PAR.ab + ' ' + parScore + ' - ' + turScore + ' ' + TUR.ab, H / 2 + 70, W);
      env.timeout(celebUntil - now + 30);
      return;
    }

    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Match Vibe');

    // ── scoreboard (team labels vertically centered against the big score) ──
    var scoreTop = y + 6;
    ctx.setFont(48);
    var score = parScore + ' - ' + turScore;
    var scm = ctx.measureText(score);
    ctx.fillText(score, Math.floor((W - scm.width) / 2), scoreTop);
    ctx.setFont(FONT.body);
    var labelY = scoreTop + Math.floor((scm.height - FONT.body) / 2);
    ctx.fillText(PAR.ab, PAD, labelY);
    var trm = ctx.measureText(TUR.ab);
    ctx.fillText(TUR.ab, W - PAD - trm.width, labelY);
    y = scoreTop + scm.height + 6;

    // ── goal ticker (latest scoring play) — only reserves space when present ──
    if (liveOk && ld.lastGoal && ld.lastGoal.name) {
      var g = ld.lastGoal;
      ctx.setFont(FONT.small);
      centerW(ctx, 'GOAL  ' + g.clk + '  ' + g.name + (g.ab ? '  (' + g.ab + ')' : ''), y + 4, W);
      y += FONT.small + 12;
    } else {
      y += 6;
    }

    // ── control row: clock readout | LIVE toggle ──
    var rowW = W - PAD * 2, half = Math.floor((rowW - GAP) / 2);
    var ctlH = uiTouchSize(env, 56);
    ctx.setFont(FONT.body);
    if (liveOk) {
      // ESPN-driven readout, framed but not tappable
      ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y, half, ctlH); ctx.setLineWidth(1);
      centerInBox(ctx, ld.label, PAD, y, half, ctlH);
    } else if (s.live) {
      ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y, half, ctlH); ctx.setLineWidth(1);
      centerInBox(ctx, ld ? '...' : 'connecting', PAD, y, half, ctlH);
    } else {
      var clk = pad2(Math.floor(s.clockMs / 60000)) + ':' + pad2(Math.floor(s.clockMs / 1000) % 60);
      drawButton(ctx, env, (s.running ? '|| ' : '> ') + clk, PAD, y, half, ctlH, 'clock');
    }
    drawButton(ctx, env, s.live ? 'LIVE: ON' : 'LIVE: OFF', PAD + half + GAP, y, half, ctlH, 'live', { filled: s.live });
    y += ctlH + 14;

    // ── tug-of-war bar ──
    var barX = PAD, barW = rowW, barH = 48;
    ctx.setLineWidth(RULE); ctx.strokeRect(barX, y, barW, barH);
    var cx = barX + barW / 2, knotX = barX + barW * (s.rope / 100), midY = y + barH / 2;
    ctx.fillRect(Math.floor(Math.min(cx, knotX)), y, Math.floor(Math.abs(knotX - cx)), barH);
    ctx.setLineWidth(RULE); ctx.drawLine(Math.floor(cx), y - 6, Math.floor(cx), y + barH + 6);
    // hollow knot: white disc + black ring, reads on top of the fill blob
    ctx.setColor('#FFFFFF'); ctx.fillCircle(Math.floor(knotX), Math.floor(midY), 11);
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.drawCircle(Math.floor(knotX), Math.floor(midY), 11);
    ctx.setLineWidth(1);
    y += barH + 8;
    ctx.setFont(FONT.small);
    centerW(ctx, s.rope < 45 ? PAR.name + ' pulling!' : s.rope > 55 ? TUR.name + ' pulling!' : 'dead even — PULL!', y, W);
    y += FONT.small + 12;

    // ── tug buttons (main play area) ──
    // The GOOOAL row keeps a fixed footprint above the bottom padding; the tug
    // pads take what is left, capped so a tall phone gets bigger buttons, not
    // two empty towers.
    var goalH = uiTouchSize(env, 72);
    var tugH = Math.min(Math.round(H * 0.42), Math.max(90, H - y - goalH - GAP - PAD));
    ctx.setFont(uiSize(28, env, { max: 40 }));
    drawButton(ctx, env, 'PULL ' + PAR.ab, barX, y, half, tugH, 'pull_par');
    drawButton(ctx, env, 'PULL ' + TUR.ab, barX + half + GAP, y, half, tugH, 'pull_tur');
    y += tugH + GAP;

    // ── GOOOAL buttons (live: celebrate only; manual: also score) ──
    ctx.setFont(FONT.body);
    drawButton(ctx, env, 'GOOOAL ' + PAR.ab, barX, y, half, goalH, 'goal_par', { filled: true });
    drawButton(ctx, env, 'GOOOAL ' + TUR.ab, barX + half + GAP, y, half, goalH, 'goal_tur', { filled: true });
    // liveOk is a draw-time fact the handler needs: publish it.
    env.cache('mvLiveOk', !!liveOk);
  },

  // Input lives here; render() is draw-only.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var hit = (env.input || {}).hit;
      var liveOk = env.cache('mvLiveOk');
      if (hit === 'goal_par') { if (!liveOk) s.parScore++; fireCeleb(env, 'par'); return true; }
      if (hit === 'goal_tur') { if (!liveOk) s.turScore++; fireCeleb(env, 'tur'); return true; }
      if (hit === 'pull_par') { s.rope = Math.max(4, s.rope - 4); return true; }
      if (hit === 'pull_tur') { s.rope = Math.min(96, s.rope + 4); return true; }
      if (hit === 'clock' && !s.live) {
        s.running = !s.running; s.lastTick = s.running ? Number(env.system.time) : 0;
        return true;
      }
      if (hit === 'live') {
        s.live = !s.live;
        if (s.live) { env.cache('liveDue', 0); env.cache('liveSeen', null); }
        return true;
      }
      return false;
    });
  },

  destroy: function (env) { env.cancelTimers(); },
};

function fireCeleb(env, teamKey) {
  env.scratch('celebTeam', teamKey);
  env.scratch('celebUntil', env.system.time + 2400);
  env.timeout(60);
}

function centerW(ctx, t, y, w) {
  var m = ctx.measureText(t);
  ctx.fillText(t, Math.floor((w - m.width) / 2), Math.floor(y));
}
function centerInBox(ctx, t, x, y, w, h) {
  var m = ctx.measureText(t);
  ctx.fillText(t, x + Math.floor((w - m.width) / 2), y + Math.floor((h - m.height) / 2));
}

function fetchLive(env) {
  env.http(FEED, function (r) {
    var t = env.system.time;
    if (!r || r.error || !r.json) { env.cache('live', { ok: false, err: 'net', ts: t }); return; }
    var comp = (((r.json.header || {}).competitions) || [])[0];
    if (!comp) { env.cache('live', { ok: false, err: 'nohdr', ts: t }); return; }
    var by = {}, comps = comp.competitors || [];
    for (var j = 0; j < comps.length; j++) {
      var ab = comps[j].team && comps[j].team.abbreviation;
      if (ab) by[ab] = comps[j];
    }
    if (!by.PAR || !by.TUR) { env.cache('live', { ok: false, err: 'nomatch', ts: t }); return; }
    var st = comp.status || {}, ty = st.type || {}, state = ty.state || 'pre';
    var label = state === 'in' ? (st.displayClock || ty.detail || 'LIVE')
              : state === 'post' ? 'FT' : 'pre-match';
    // latest goal for the ticker
    var lastGoal = null, ke = r.json.keyEvents || [];
    for (var k = 0; k < ke.length; k++) {
      var e = ke[k];
      if (!e.scoringPlay) continue;
      var nm = (e.participants && e.participants[0] && e.participants[0].athlete
                && (e.participants[0].athlete.shortName || e.participants[0].athlete.displayName)) || '';
      var m = /\(([^)]+)\)/.exec(e.text || '');
      var who = m ? m[1] : '';
      var gab = /para/i.test(who) ? 'PAR' : /t.?rk|turk/i.test(who) ? 'TUR' : '';
      lastGoal = { clk: (e.clock && e.clock.displayValue) || '', name: nm, ab: gab };
    }
    env.cache('live', {
      ok: true,
      par: parseInt(by.PAR.score || '0', 10),
      tur: parseInt(by.TUR.score || '0', 10),
      state: state, label: label, lastGoal: lastGoal, ts: t,
    });
  });
}
