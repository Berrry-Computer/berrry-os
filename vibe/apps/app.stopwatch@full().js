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

    // Back on Escape
    if (env.input.key === 'Escape') { env.back(); return; }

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
    // Keyboard shortcuts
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

    // Tick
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

    // Header
    ctx.setFont(18);
    ctx.fillText('< Back', 12, 28);
    env.hitZone(0, 0, 100, 40, 'back_btn');
    if (env.input.hit === 'back_btn') { env.back(); return; }

    var title = 'Stopwatch';
    var tm = ctx.measureText(title);
    ctx.fillText(title, Math.floor((W - tm.w) / 2), 28);

    // Time display
    var totalMs = s.elapsed;
    var mins = Math.floor(totalMs / 60000);
    var secs = Math.floor((totalMs % 60000) / 1000);
    var ms = Math.floor((totalMs % 1000) / 10);
    var timeStr = pad2(mins) + ':' + pad2(secs) + '.' + pad2(ms);

    ctx.setFont(64);
    var ttm = ctx.measureText(timeStr);
    ctx.fillText(timeStr, Math.floor((W - ttm.w) / 2), 180);

    // Buttons
    var btnY = 240;
    var btnH = 50;
    var btnW = Math.floor((W - 48) / 2);
    ctx.setFont(22);

    // Left button: Lap or Reset
    var leftLabel = s.running ? 'Lap [L]' : 'Reset [R]';
    var leftId = s.running ? 'lap' : 'reset';
    ctx.strokeRect(16, btnY, btnW, btnH);
    var llm = ctx.measureText(leftLabel);
    ctx.fillText(leftLabel, 16 + Math.floor((btnW - llm.w) / 2), btnY + 34);
    env.hitZone(16, btnY, btnW, btnH, leftId);

    // Right button: Start/Stop
    var rightLabel = s.running ? 'Stop' : 'Start';
    var rx = 32 + btnW;
    if (s.running) {
      ctx.strokeRect(rx, btnY, btnW, btnH);
    } else {
      ctx.fillRect(rx, btnY, btnW, btnH);
      ctx.setColor('#FFFFFF');
    }
    var rlm = ctx.measureText(rightLabel);
    ctx.fillText(rightLabel, rx + Math.floor((btnW - rlm.w) / 2), btnY + 34);
    if (!s.running) ctx.setColor('#000000');
    env.hitZone(rx, btnY, btnW, btnH, 'startstop');

    // Laps list
    if (s.laps.length > 0) {
      ctx.setColor('#000000');
      ctx.setAlpha(0.15);
      ctx.drawLine(16, 310, W - 16, 310);
      ctx.setAlpha(1);

      ctx.setFont(16);
      ctx.setAlpha(0.5);
      ctx.fillText('Laps', 16, 334);
      ctx.setAlpha(1);

      ctx.clip(0, 344, W, H - 344);
      ctx.setFont(18);
      var lapY = 344;
      var start = s.lapScrollY;
      for (var i = s.laps.length - 1 - start; i >= 0; i--) {
        if (lapY > H) break;
        var lapNum = 'Lap ' + (i + 1);
        var lapTime = formatMs(s.laps[i]);
        ctx.fillText(lapNum, 24, lapY + 20);
        var ltm = ctx.measureText(lapTime);
        ctx.fillText(lapTime, W - ltm.w - 24, lapY + 20);

        // Delta from previous lap
        if (i > 0) {
          var delta = s.laps[i] - s.laps[i - 1];
          ctx.setAlpha(0.4);
          ctx.setFont(14);
          var deltaStr = '+' + formatMs(delta);
          var dtm = ctx.measureText(deltaStr);
          ctx.fillText(deltaStr, W - dtm.w - 24, lapY + 38);
          ctx.setAlpha(1);
          ctx.setFont(18);
        }

        ctx.setAlpha(0.1);
        ctx.drawLine(24, lapY + 44, W - 24, lapY + 44);
        ctx.setAlpha(1);
        lapY += 48;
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
