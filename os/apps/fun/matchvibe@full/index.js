// app.matchvibe@full — in-stadium companion for Paraguay vs Türkiye.
// Tug-of-war momentum bar (two people mash their side), match clock, and a
// GOOOAL button per team that fires a fullscreen celebration.
// LIVE mode polls ESPN's keyless feed (~30s) to auto-fill score + clock and
// auto-celebrate real goals. Tug-of-war + GOOOAL stay manual for fun.
// E-ink: solid fills, fat touch targets, no gradients/anim.

var PAR = { key: 'par', name: 'Paraguay', ab: 'PAR' };
var TUR = { key: 'tur', name: 'Türkiye', ab: 'TUR' };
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

  // Retained tree (uiTreeMode): header card + one body card, or a single
  // full-screen card while a goal is being celebrated. Timers, the live poll
  // and the auto-celebrate run in vibeTree, once per frame on either path.
  layout: function (env) { return uiTreeMode(env) ? vibeTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, vibeTree(env));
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

function vibeTree(env) {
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
    env.timeout(celebUntil - now + 30);
    return ui.zstack({ key: 'vibe' }, [ui.canvas({
      key: 'celeb', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, team.key, parScore, turScore], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#000000'); ctx.fillRect(0, 0, W, H); ctx.setColor('#FFFFFF');
        ctx.setFont(FONT.jumbo, 'bold'); centerW(ctx, 'Goooal!', H / 2 - uiPx(env, 80), W);
        ctx.setFont(FONT.hero, 'bold'); centerW(ctx, team.name, H / 2, W);
        ctx.setFont(FONT.key); centerW(ctx, PAR.ab + ' ' + parScore + ' - ' + turScore + ' ' + TUR.ab, H / 2 + uiPx(env, 70), W);
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  // liveOk is a draw-time fact the handler needs: publish it.
  env.cache('mvLiveOk', !!liveOk);

  var top = uiHeaderHeight(env);
  var clk = pad2(Math.floor(s.clockMs / 60000)) + ':' + pad2(Math.floor(s.clockMs / 1000) % 60);
  var pr = env.input.pressed || null;  // lint-render-input: allow
  return ui.zstack({ key: 'vibe' }, [ui.header(env, 'Match Vibe'), ui.canvas({
    key: 'body', x: 0, y: top, w: W, h: H - top, origin: 'widget', zones: true,
    deps: [W, H, top, parScore, turScore, liveOk, !!s.live, !!s.running, clk, s.rope, pr,
           liveOk ? [ld.label, ld.lastGoal] : (s.live ? !!ld : null)],
    transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, top, W, H - top);   // opaque card
      ctx.setColor('#000000');
      var y = top;
      // ── scoreboard (team labels vertically centered against the big score) ──
      // Round 4: the score is the hero value, bold jumbo.
      var scoreTop = y;
      ctx.setFont(FONT.jumbo, 'bold');
      var score = parScore + ' - ' + turScore;
      var scm = ctx.measureText(score);
      ctx.fillText(score, Math.floor((W - scm.width) / 2), scoreTop);
      ctx.setFont(FONT.body, 'bold');
      var labelY = midTextY(ctx, scoreTop, scm.height);
      ctx.fillText(PAR.ab, PAD, labelY);
      var trm = ctx.measureText(TUR.ab);
      ctx.fillText(TUR.ab, W - PAD - trm.width, labelY);
      y = scoreTop + scm.height + GAP;

      // ── goal ticker (latest scoring play) — only reserves space when present ──
      if (liveOk && ld.lastGoal && ld.lastGoal.name) {
        var g = ld.lastGoal;
        ctx.setFont(FONT.small);
        centerW(ctx, 'Goal  ' + g.clk + '  ' + g.name + (g.ab ? '  (' + g.ab + ')' : ''), y + 4, W);
        y += FONT.small + GAP * 2;
      } else {
        y += GAP;
      }

      // ── control row: clock readout | LIVE toggle ──
      var rowW = W - PAD * 2, half = Math.floor((rowW - GAP) / 2);
      var ctlH = Math.max(uiPx(env, 56), uiMinTouchPx(env));
      ctx.setFont(FONT.body);
      if (liveOk) {
        // ESPN-driven readout, a plain 2px frame but not tappable
        drawKey(ctx, env, ld.label, PAD, y, half, ctlH, null, { bold: true });
      } else if (s.live) {
        drawKey(ctx, env, ld ? '...' : 'Connecting', PAD, y, half, ctlH, null);
      } else {
        drawButton(ctx, env, (s.running ? '|| ' : '> ') + clk, PAD, y, half, ctlH, 'clock', { size: FONT.body });
      }
      // Live is a toggle key: black = on.
      drawButton(ctx, env, 'Live', PAD + half + GAP, y, half, ctlH, 'live', { filled: s.live, size: FONT.body });
      y += ctlH + GAP * 2;

      // ── tug-of-war bar ──
      var barX = PAD, barW = rowW, barH = uiPx(env, 48);
      ctx.setLineWidth(uiLine(env, 2)); ctx.strokeRect(barX, y, barW, barH);
      var cx = barX + barW / 2, knotX = barX + barW * (s.rope / 100), midY = y + barH / 2;
      ctx.fillRect(Math.floor(Math.min(cx, knotX)), y, Math.floor(Math.abs(knotX - cx)), barH);
      ctx.setLineWidth(RULE); ctx.drawLine(Math.floor(cx), y - GAP, Math.floor(cx), y + barH + GAP);
      // hollow knot: white disc + black ring, reads on top of the fill blob
      var knotR = uiPx(env, 11);
      ctx.setColor('#FFFFFF'); ctx.fillCircle(Math.floor(knotX), Math.floor(midY), knotR);
      ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.drawCircle(Math.floor(knotX), Math.floor(midY), knotR);
      ctx.setLineWidth(1);
      y += barH + GAP * 2;
      ctx.setFont(FONT.small);
      centerW(ctx, s.rope < 45 ? PAR.name + ' pulling!' : s.rope > 55 ? TUR.name + ' pulling!' : 'Dead even, pull!', y, W);
      y += textHeight(ctx) + GAP * 2;

      // ── tug buttons (main play area) ──
      // The Goal row keeps a natural key height; the tug pads take what is left
      // but stop at a natural size too (round 4: a tall phone gets air under the
      // controls, not two towers).
      var goalH = Math.max(uiPx(env, 72), uiMinTouchPx(env));
      var tugH = Math.min(uiPx(env, 260), Math.max(90, H - y - goalH - GAP - PAD));
      drawButton(ctx, env, 'Pull ' + PAR.ab, barX, y, half, tugH, 'pull_par', { size: FONT.key });
      drawButton(ctx, env, 'Pull ' + TUR.ab, barX + half + GAP, y, half, tugH, 'pull_tur', { size: FONT.key });
      y += tugH + GAP;

      // ── Goal buttons (live: celebrate only; manual: also score) ──
      drawButton(ctx, env, 'Goal ' + PAR.ab, barX, y, half, goalH, 'goal_par', { filled: true, size: FONT.body });
      drawButton(ctx, env, 'Goal ' + TUR.ab, barX + half + GAP, y, half, goalH, 'goal_tur', { filled: true, size: FONT.body });
    }
  }).enter({ opacity: 1, scale: 1 })]);
}

function fireCeleb(env, teamKey) {
  env.scratch('celebTeam', teamKey);
  env.scratch('celebUntil', env.system.time + 2400);
  env.timeout(60);
}

function centerW(ctx, t, y, w) {
  var m = ctx.measureText(t);
  ctx.fillText(t, Math.floor((w - m.width) / 2), Math.floor(y));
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
