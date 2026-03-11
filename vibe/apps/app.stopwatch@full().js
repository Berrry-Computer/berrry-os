export default {
  name: 'app.stopwatch',
  params: {},

  init(env) {
    initState(env, { elapsed: 0, running: false, laps: [], lapScrollY: 0, startedAt: null });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    // Controls
    if (env.input.hit === 'startstop' || env.input.key === 'Enter' || env.input.key === ' ') {
      s.running = !s.running;
      if (s.running) {
        s.startedAt = Date.now();
        env.timer(1000);
      } else {
        s.elapsed += Date.now() - s.startedAt;
        s.startedAt = null;
        env.cancelTimers();
      }
    } else if ((env.input.hit === 'lap' || env.input.text === 'l') && s.running) {
      var current = s.elapsed + (Date.now() - s.startedAt);
      s.laps.push(current);
    } else if ((env.input.hit === 'reset' || env.input.text === 'r') && !s.running) {
      s.elapsed = 0;
      s.startedAt = null;
      s.laps = [];
    }

    // Compute display elapsed
    var displayElapsed = s.elapsed;
    if (s.running) {
      displayElapsed += Date.now() - s.startedAt;
      env.timer(1000);
    }

    // Scroll laps
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'up') s.lapScrollY += 3;
      if (env.input.swipe.dir === 'down') s.lapScrollY = Math.max(0, s.lapScrollY - 3);
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'STOPWATCH');
    y += GAP * 3;

    // Time display
    var timeStr = formatHMS(displayElapsed);
    ctx.setFont(FONT.jumbo);
    centerText(ctx, timeStr, y, W);
    var tm = ctx.measureText(timeStr);
    y += tm.height + GAP * 3;

    // Buttons
    var btnH = 50;
    var btnW = Math.floor((W - PAD * 3) / 2);
    ctx.setFont(FONT.section);

    // Left: Lap or Reset
    var leftLabel = s.running ? 'LAP [L]' : 'RESET [R]';
    var leftId = s.running ? 'lap' : 'reset';
    drawButton(ctx, env, leftLabel, PAD, y, btnW, btnH, leftId, {});

    // Right: Start/Stop
    var rightLabel = s.running ? 'STOP' : 'START';
    drawButton(ctx, env, rightLabel, PAD * 2 + btnW, y, btnW, btnH, 'startstop', { filled: !s.running });
    y += btnH + GAP * 2;

    // Laps
    if (s.laps.length > 0) {
      ctx.setColor('#000000');
      ctx.fillRect(PAD, y, W - PAD * 2, 2);
      y += 2 + GAP * 2;

      ctx.setFont(FONT.body);
      var lapsM = ctx.measureText('LAPS');
      ctx.fillText('LAPS', PAD, y);
      y += lapsM.height + GAP;
      ctx.fillRect(PAD, y, W - PAD * 2, 1);
      y += 1 + GAP;

      ctx.clip(0, y, W, H - y);
      ctx.setFont(FONT.body);
      var lapTextM = ctx.measureText('Mg');
      var lapRowH = lapTextM.height * 2 + GAP;
      var start = s.lapScrollY;
      for (var i = s.laps.length - 1 - start; i >= 0; i--) {
        if (y > H) break;
        var lapNum = 'Lap ' + (i + 1);
        var lapTime = formatMs(s.laps[i]);
        var lnm = ctx.measureText(lapNum);
        ctx.fillText(lapNum, PAD, y + Math.floor((lapRowH - lnm.height) / 2));
        rightText(ctx, lapTime, y + Math.floor((lapRowH - lnm.height) / 2), W);

        // Delta
        if (i > 0) {
          var delta = s.laps[i] - s.laps[i - 1];
          ctx.setFont(FONT.label);
          rightText(ctx, '+' + formatMs(delta), y + Math.floor(lapRowH / 2) + GAP, W);
          ctx.setFont(FONT.body);
        }

        ctx.fillRect(PAD, y + lapRowH - 1, W - PAD * 2, 1);
        y += lapRowH;
      }
      ctx.unclip();
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
