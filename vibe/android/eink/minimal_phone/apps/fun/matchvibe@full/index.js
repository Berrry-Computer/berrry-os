// app.matchvibe@full — in-stadium companion for Paraguay vs Türkiye.
// Tug-of-war momentum bar (two people mash their side), live match clock,
// and a GOOOAL button per team that fires a fullscreen celebration.
// Designed for e-ink: solid fills, fat touch targets, no gradients/anim.

var PAR = { key: 'par', name: 'PARAGUAY', ab: 'PAR' };
var TUR = { key: 'tur', name: 'TURKIYE', ab: 'TUR' };

module.exports = {
  init: function (env) {
    initState(env, {
      parScore: 0,
      turScore: 0,
      rope: 50,        // 0=PAR pole, 100=TUR pole, 50=even
      clockMs: 0,      // accumulated match time
      running: false,
      lastTick: 0,     // epoch ms of last running render
    });
  },

  render: function (ctx, env) {
    var s = env.state;
    var now = env.system.time;
    var W = env.w, H = env.h;

    // ── advance clock ──
    if (s.running) {
      if (s.lastTick) s.clockMs += Math.max(0, now - s.lastTick);
      s.lastTick = now;
      env.timer(1000);
    } else {
      s.lastTick = 0;
    }

    // ── celebration overlay takes the whole screen ──
    var celebUntil = env.scratch('celebUntil') || 0;
    if (now < celebUntil) {
      var team = env.scratch('celebTeam') === 'tur' ? TUR : PAR;
      ctx.clear('#000000');
      ctx.setColor('#FFFFFF');
      ctx.setFont(64);
      var g = 'GOOOAL!';
      var gm = ctx.measureText(g);
      ctx.fillText(g, Math.floor((W - gm.width) / 2), Math.floor(H / 2) - 80);
      ctx.setFont(40);
      var tm = ctx.measureText(team.name);
      ctx.fillText(team.name, Math.floor((W - tm.width) / 2), Math.floor(H / 2));
      ctx.setFont(28);
      var sc = PAR.ab + ' ' + s.parScore + ' - ' + s.turScore + ' ' + TUR.ab;
      var sm = ctx.measureText(sc);
      ctx.fillText(sc, Math.floor((W - sm.width) / 2), Math.floor(H / 2) + 70);
      env.timeout(celebUntil - now + 30);
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Match Vibe');

    // ── scoreboard ──
    ctx.setFont(FONT.small);
    var clk = pad2(Math.floor(s.clockMs / 60000)) + ':' + pad2(Math.floor(s.clockMs / 1000) % 60);
    if (env.hitZone) env.hitZone(0, y, W, 70, 'clock');
    ctx.setFont(48);
    var score = s.parScore + ' - ' + s.turScore;
    var scm = ctx.measureText(score);
    ctx.fillText(score, Math.floor((W - scm.width) / 2), y + 6);
    ctx.setFont(FONT.body);
    ctx.fillText(PAR.ab, PAD, y + 18);
    var trm = ctx.measureText(TUR.ab);
    ctx.fillText(TUR.ab, W - PAD - trm.width, y + 18);
    // clock pill, centered under score
    ctx.setFont(FONT.small);
    var clkTxt = (s.running ? '' : '|| ') + clk + (s.running ? '  (tap=pause)' : '  (tap=start)');
    centerText(ctx, clkTxt, y + 62, W);
    y += 90;

    // ── tug-of-war bar ──
    var barX = PAD, barW = W - PAD * 2, barY = y, barH = 56;
    ctx.setLineWidth(RULE);
    ctx.strokeRect(barX, barY, barW, barH);
    var cx = barX + barW / 2;
    var knotX = barX + barW * (s.rope / 100);
    // solid blob from center to knot = magnitude + direction of the pull
    var bx = Math.min(cx, knotX), bw = Math.abs(knotX - cx);
    ctx.fillRect(Math.floor(bx), barY, Math.floor(bw), barH);
    // center tick
    ctx.setLineWidth(RULE);
    ctx.drawLine(Math.floor(cx), barY - 6, Math.floor(cx), barY + barH + 6);
    // knot
    ctx.fillCircle(Math.floor(knotX), barY + barH / 2, 10);
    ctx.setLineWidth(1);
    y += barH + 10;

    ctx.setFont(FONT.small);
    var lead = s.rope < 45 ? PAR.name + ' pulling!'
             : s.rope > 55 ? TUR.name + ' pulling!'
             : 'dead even — PULL!';
    centerText(ctx, lead, y, W);
    y += FONT.small + 14;

    // ── tug buttons (the main play area) ──
    var half = Math.floor((barW - GAP) / 2);
    var tugH = Math.max(96, Math.floor((H - y - 110) ));
    ctx.setFont(28);
    if (drawButton(ctx, env, 'PULL ' + PAR.ab, barX, y, half, tugH, 'pull_par')) {
      s.rope = Math.max(4, s.rope - 4);
    }
    if (drawButton(ctx, env, 'PULL ' + TUR.ab, barX + half + GAP, y, half, tugH, 'pull_tur')) {
      s.rope = Math.min(96, s.rope + 4);
    }
    y += tugH + GAP;

    // ── goal buttons ──
    ctx.setFont(FONT.body);
    if (drawButton(ctx, env, 'GOOOAL ' + PAR.ab, barX, y, half, 72, 'goal_par', { filled: true })) {
      s.parScore++; fireCeleb(env, 'par');
    }
    if (drawButton(ctx, env, 'GOOOAL ' + TUR.ab, barX + half + GAP, y, half, 72, 'goal_tur', { filled: true })) {
      s.turScore++; fireCeleb(env, 'tur');
    }

    // ── input: clock toggle + reset (long-press scoreboard via clock zone) ──
    if (env.input.hit === 'clock') {
      s.running = !s.running;
      s.lastTick = s.running ? now : 0;
    }
    if (handleBack(env)) return;
  },

  destroy: function (env) { env.cancelTimers(); },
};

function fireCeleb(env, teamKey) {
  env.scratch('celebTeam', teamKey);
  env.scratch('celebUntil', env.system.time + 2400);
  env.timeout(60);
}
