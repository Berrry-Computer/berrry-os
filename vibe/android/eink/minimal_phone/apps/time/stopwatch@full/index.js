module.exports = {
  name: 'app.stopwatch',
  params: {},

  init(env) {
    initState(env, { elapsed: 0, running: false, laps: [], lapScrollY: 0, startedAt: null });
  },

  // Input is handled here; render() is draw-only.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var input = env.input || {};

      if (input.hit === 'startstop' || input.key === 'Enter' || input.key === ' ') {
        s.running = !s.running;
        if (s.running) {
          s.startedAt = Date.now();
          env.timer(1000);
        } else {
          s.elapsed += Date.now() - s.startedAt;
          s.startedAt = null;
          env.cancelTimers();
        }
        return true;
      }
      if ((input.hit === 'lap' || input.text === 'l') && s.running) {
        s.laps.push(s.elapsed + (Date.now() - s.startedAt));
        return true;
      }
      if ((input.hit === 'reset' || input.text === 'r') && !s.running) {
        s.elapsed = 0;
        s.startedAt = null;
        s.laps = [];
        return true;
      }

      return pageListInput(env, { stateKey: 'lapScrollY' });
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // Compute display elapsed
    var displayElapsed = s.elapsed;
    if (s.running) {
      displayElapsed += Date.now() - s.startedAt;
      env.timer(1000);
    }


    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Stopwatch');
    y += H < 360 ? GAP : GAP * 3;

    // Time display — scale to available height so the same widget fits
    // both full-screen and a small inline/embedded card.
    var timeFont = H < 220 ? FONT.heading : (H < 360 ? FONT.hero : FONT.jumbo);
    var timeStr = formatHMS(displayElapsed);
    ctx.setFont(timeFont);
    centerText(ctx, timeStr, y, W);
    var tm = ctx.measureText(timeStr);
    y += tm.height + (H < 360 ? GAP : GAP * 3);

    // Buttons
    var btnH = uiTouchSize(env, 50, { min: 48, max: 88 });
    var btnW = Math.floor((W - PAD * 3) / 2);
    ctx.setFont(FONT.section);

    // Left: Lap or Reset
    var leftLabel = s.running ? 'LAP [L]' : 'RESET [R]';
    var leftId = s.running ? 'lap' : 'reset';
    drawButton(ctx, env, leftLabel, PAD, y, btnW, btnH, leftId, {});

    // Right: Start/Stop
    var rightLabel = s.running ? 'STOP' : 'START [Enter]';
    drawButton(ctx, env, rightLabel, PAD * 2 + btnW, y, btnW, btnH, 'startstop', { filled: !s.running });
    y += btnH + GAP * 2;

    // Laps (only when there's vertical room left to show them)
    if (s.laps.length > 0 && H - y > 60) {
      ctx.setColor('#000000');
      ctx.fillRect(PAD, y, W - PAD * 2, RULE);
      y += RULE + GAP * 2;

      ctx.setFont(FONT.body);
      var lapsM = ctx.measureText('LAPS');
      ctx.fillText('LAPS', PAD, y);
      y += lapsM.height + GAP;
      ctx.fillRect(PAD, y, W - PAD * 2, RULE);
      y += RULE + GAP;

      ctx.setFont(FONT.body);
      var lapTextM = ctx.measureText('Mg');
      var lapRowH = lapTextM.height * 2 + GAP;

      pageList(ctx, env, {
        items: s.laps.slice().reverse(), y: y, h: H - y - GAP - uiPagerHeight(env), rowH: lapRowH,
        stateKey: 'lapScrollY', managed: true,
        renderItem: function(i, ix, iy, iw) {
          var real = s.laps.length - 1 - i;
          ctx.setFont(FONT.body);
          var lapNum = 'Lap ' + (real + 1);
          var lapTime = formatMs(s.laps[real]);
          var lnm = ctx.measureText(lapNum);
          ctx.fillText(lapNum, ix, iy + Math.floor((lapRowH - lnm.height) / 2));
          rightText(ctx, lapTime, iy + Math.floor((lapRowH - lnm.height) / 2), W);

          // Delta
          if (real > 0) {
            var delta = s.laps[real] - s.laps[real - 1];
            var sign = delta >= 0 ? '+' : '-';
            ctx.setFont(FONT.label);
            rightText(ctx, sign + formatMs(Math.abs(delta)), iy + Math.floor(lapRowH / 2) + GAP, W);
          }

          ctx.fillRect(ix, iy + lapRowH - RULE, W - PAD * 2, RULE);
        }
      });
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
