export default {
  name: 'app.stopwatch',
  params: {},

  init(env) {
    initState(env, { elapsed: 0, running: false, laps: [], lapScrollY: 0 });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    // Controls
    if (env.input.hit === 'startstop' || env.input.key === 'Enter' || env.input.key === ' ') {
      s.running = !s.running;
      if (s.running) env.timer(1000);
      else env.cancelTimers();
    } else if ((env.input.hit === 'lap' || env.input.text === 'l') && s.running) {
      s.laps.push(s.elapsed);
    } else if ((env.input.hit === 'reset' || env.input.text === 'r') && !s.running) {
      s.elapsed = 0;
      s.laps = [];
    }

    if (s.running) {
      s.elapsed += 1000;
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
    var timeStr = formatHMS(s.elapsed);
    ctx.setFont(FONT.jumbo);
    centerText(ctx, timeStr, y, W);
    var tm = ctx.measureText(timeStr);
    y += tm.h + GAP * 3;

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
      y += lapsM.h + GAP;
      ctx.fillRect(PAD, y, W - PAD * 2, 1);
      y += 1 + GAP;

      ctx.clip(0, y, W, H - y);
      ctx.setFont(FONT.body);
      var lapTextM = ctx.measureText('Mg');
      var lapRowH = lapTextM.h * 2 + GAP;
      var start = s.lapScrollY;
      for (var i = s.laps.length - 1 - start; i >= 0; i--) {
        if (y > H) break;
        var lapNum = 'Lap ' + (i + 1);
        var lapTime = formatMs(s.laps[i]);
        var lnm = ctx.measureText(lapNum);
        ctx.fillText(lapNum, PAD, y + Math.floor((lapRowH - lnm.h) / 2));
        rightText(ctx, lapTime, y + Math.floor((lapRowH - lnm.h) / 2), W);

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

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 3;
    var r = Math.floor(Math.min(w, h) * 0.35);
    ctx.drawCircle(cx, cy, r);
    // Hour hand
    ctx.drawLine(cx, cy, cx, cy - Math.floor(r * 0.6));
    // Minute hand
    ctx.drawLine(cx, cy, cx + Math.floor(r * 0.45), cy);
    // Top stem
    ctx.drawLine(cx, cy - r, cx, cy - r - 4);
    ctx.drawLine(cx - 4, cy - r - 4, cx + 4, cy - r - 4);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
