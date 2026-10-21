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
    var small = H < 360;
    y += small ? GAP : GAP * 3;

    // Time display: the bold hero. Scales down for small inline/embedded cards.
    var timeFont = H < 220 ? FONT.heading : (small ? FONT.hero : FONT.jumbo);
    var timeStr = formatHMS(displayElapsed);
    ctx.setFont(timeFont, 'bold');
    centerText(ctx, timeStr, y, W);
    y += textHeight(ctx) + (small ? GAP : GAP * 4);

    // Keys: Lap/Reset plain, Start primary (black) while stopped. Natural
    // height; a taller screen gives the extra room to the lap list.
    var btnH = Math.max(uiPx(env, 56), uiMinTouchPx(env));
    var btnW = Math.floor((W - PAD * 2 - GAP * 2) / 2);
    var leftLabel = s.running ? 'Lap' : 'Reset';
    var leftId = s.running ? 'lap' : 'reset';
    drawButton(ctx, env, leftLabel, PAD, y, btnW, btnH, leftId, { size: FONT.body });
    var rightLabel = s.running ? 'Stop' : 'Start';
    drawButton(ctx, env, rightLabel, W - PAD - btnW, y, btnW, btnH, 'startstop', { filled: !s.running, size: FONT.body });
    y += btnH + GAP;
    if (!small) {
      ctx.setFont(FONT.small);
      centerText(ctx, s.running ? 'L to lap, Enter to stop' : 'Enter to start, R to reset', y, W);
      y += textHeight(ctx) + GAP * 3;
    } else {
      y += GAP;
    }

    // Laps (only when there's vertical room left to show them)
    if (s.laps.length > 0 && H - y > 60) {
      y = sectionLabel(ctx, env, 'Laps', y, { right: s.laps.length + (s.laps.length === 1 ? ' lap' : ' laps') });
      y = drawRule(ctx, env, y) + GAP;

      ctx.setFont(FONT.body);
      var lapRowH = Math.max(uiPx(env, 56), textHeight(ctx) + GAP * 3);

      pageList(ctx, env, {
        items: s.laps.slice().reverse(), y: y, h: H - y - GAP - uiPagerHeight(env), rowH: lapRowH,
        stateKey: 'lapScrollY', managed: true,
        renderItem: function(i, ix, iy, iw) {
          var real = s.laps.length - 1 - i;
          ctx.setColor('#000000');
          ctx.setFont(FONT.body);
          var ty = midTextY(ctx, iy, lapRowH);
          ctx.fillText('Lap ' + (real + 1), ix, ty);
          // The lap time is the row's key number (bold, right margin); the
          // split from the previous lap is a plain caption left of it.
          ctx.setFont(FONT.body, 'bold');
          var lapTime = formatMs(s.laps[real]);
          var ltw = ctx.measureText(lapTime).width;
          ctx.fillText(lapTime, W - PAD - ltw, ty);
          if (real > 0) {
            var delta = s.laps[real] - s.laps[real - 1];
            var dstr = (delta >= 0 ? '+' : '-') + formatMs(Math.abs(delta));
            ctx.setFont(FONT.small);
            var dw = ctx.measureText(dstr).width;
            ctx.fillText(dstr, W - PAD - ltw - GAP * 3 - dw, midTextY(ctx, iy, lapRowH));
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
