export default {
  name: 'app.stopwatch',
  params: {},

  init(env) {
    var s = env.state;
    if (s.elapsed == null) s.elapsed = 0;
    if (s.running == null) s.running = false;
    if (!s.laps) s.laps = [];
    if (s.lapScrollY == null) s.lapScrollY = 0;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;
    var PAD = 20;
    var GAP = 8;

    if (env.input.key === 'Escape') { env.back(); return; }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    // Controls
    if (env.input.hit === 'startstop') {
      s.running = !s.running;
      if (s.running) env.timer(100);
      else env.cancelTimers();
    } else if (env.input.hit === 'lap' && s.running) {
      s.laps.push(s.elapsed);
    } else if (env.input.hit === 'reset' && !s.running) {
      s.elapsed = 0;
      s.laps = [];
    }
    if (env.input.key === 'Enter' || env.input.key === ' ') {
      s.running = !s.running;
      if (s.running) env.timer(100);
      else env.cancelTimers();
    } else if (env.input.text === 'l' && s.running) {
      s.laps.push(s.elapsed);
    } else if (env.input.text === 'r' && !s.running) {
      s.elapsed = 0;
      s.laps = [];
    }

    if (s.running) {
      s.elapsed += 100;
      env.timer(100);
    }

    // Scroll laps
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'up') s.lapScrollY += 3;
      if (env.input.swipe.dir === 'down') s.lapScrollY = Math.max(0, s.lapScrollY - 3);
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Header
    var y = PAD;
    ctx.setFont(18);
    ctx.fillText('< Back', PAD, y);
    env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');
    ctx.setFont(22);
    var ttm = ctx.measureText('STOPWATCH');
    ctx.fillText('STOPWATCH', Math.floor((W - ttm.w) / 2), y);
    y += 26 + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP * 4;

    // Time display
    var totalMs = s.elapsed;
    var mins = Math.floor(totalMs / 60000);
    var secs = Math.floor((totalMs % 60000) / 1000);
    var ms = Math.floor((totalMs % 1000) / 10);
    var timeStr = pad2(mins) + ':' + pad2(secs) + '.' + pad2(ms);

    ctx.setFont(64);
    var tm = ctx.measureText(timeStr);
    ctx.fillText(timeStr, Math.floor((W - tm.w) / 2), y);
    y += 68 + GAP * 3;

    // Buttons
    var btnH = 50;
    var btnW = Math.floor((W - PAD * 3) / 2);
    ctx.setFont(20);

    // Left: Lap or Reset
    var leftLabel = s.running ? 'LAP [L]' : 'RESET [R]';
    var leftId = s.running ? 'lap' : 'reset';
    ctx.strokeRect(PAD, y, btnW, btnH);
    var llm = ctx.measureText(leftLabel);
    ctx.fillText(leftLabel, PAD + Math.floor((btnW - llm.w) / 2), y + Math.floor((btnH - 20) / 2));
    env.hitZone(PAD, y, btnW, btnH, leftId);

    // Right: Start/Stop
    var rightLabel = s.running ? 'STOP' : 'START';
    var rx = PAD * 2 + btnW;
    if (s.running) {
      ctx.strokeRect(rx, y, btnW, btnH);
    } else {
      ctx.fillRect(rx, y, btnW, btnH);
      ctx.setColor('#FFFFFF');
    }
    var rlm = ctx.measureText(rightLabel);
    ctx.fillText(rightLabel, rx + Math.floor((btnW - rlm.w) / 2), y + Math.floor((btnH - 20) / 2));
    if (!s.running) ctx.setColor('#000000');
    env.hitZone(rx, y, btnW, btnH, 'startstop');
    y += btnH + GAP * 2;

    // Laps
    if (s.laps.length > 0) {
      ctx.setColor('#000000');
      ctx.setAlpha(1);
      ctx.fillRect(PAD, y, W - PAD * 2, 2);
      y += 2 + GAP * 2;

      ctx.setFont(18);
      ctx.fillText('LAPS', PAD, y);
      y += 22 + GAP;
      ctx.fillRect(PAD, y, W - PAD * 2, 1);
      y += 1 + GAP;

      ctx.clip(0, y, W, H - y);
      ctx.setFont(18);
      var lapRowH = 44;
      var start = s.lapScrollY;
      for (var i = s.laps.length - 1 - start; i >= 0; i--) {
        if (y > H) break;
        var lapNum = 'Lap ' + (i + 1);
        var lapTime = formatMs(s.laps[i]);
        ctx.fillText(lapNum, PAD, y + 18);
        var ltm = ctx.measureText(lapTime);
        ctx.fillText(lapTime, W - ltm.w - PAD, y + 18);

        // Delta
        if (i > 0) {
          var delta = s.laps[i] - s.laps[i - 1];
          ctx.setAlpha(0.6);
          ctx.setFont(15);
          var deltaStr = '+' + formatMs(delta);
          var dtm = ctx.measureText(deltaStr);
          ctx.fillText(deltaStr, W - dtm.w - PAD, y + 36);
          ctx.setAlpha(1);
          ctx.setFont(18);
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

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

function formatMs(totalMs) {
  var mins = Math.floor(totalMs / 60000);
  var secs = Math.floor((totalMs % 60000) / 1000);
  var ms = Math.floor((totalMs % 1000) / 10);
  return pad2(mins) + ':' + pad2(secs) + '.' + pad2(ms);
}
