module.exports = {
  name: 'interactive.timer.pomodoro',
  params: { duration: 25, sessions: 4 },

  init(env) {
    initState(env, {
      remaining: env.params.duration * 60,
      running: false,
      completed: 0,
      totalSessions: env.params.sessions,
      lastTick: null
    });
  },

  // Input is handled here; render() is draw-only apart from the real-time
  // countdown, which cannot live in onInput (timer pulses produce no input
  // events). That tick is idempotent: a second render in the same second
  // computes elapsedSecs === 0 and changes nothing.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    var input = env.input || {};

    if (handleBack(env)) return true;

    if (input.hit === 'start') {
      s.running = !s.running;
      if (s.running) {
        s.lastTick = Date.now();
        env.timer(1000);
      } else {
        // Update remaining on pause
        if (s.lastTick) {
          var elapsed = Math.floor((Date.now() - s.lastTick) / 1000);
          s.remaining = Math.max(0, s.remaining - elapsed);
          s.lastTick = null;
        }
        env.cancelTimers();
      }
      return true;
    }
    if (input.hit === 'reset') {
      s.running = false;
      s.remaining = env.params.duration * 60;
      s.lastTick = null;
      env.cancelTimers();
      return true;
    }
    return false;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // Tick down using real time
    if (s.running && s.lastTick) {
      var now = Date.now();
      var elapsedSecs = Math.floor((now - s.lastTick) / 1000);
      if (elapsedSecs > 0) {
        s.remaining = Math.max(0, s.remaining - elapsedSecs);
        s.lastTick = now;
      }
      if (s.remaining <= 0) {
        s.completed++;
        s.running = false;
        s.remaining = env.params.duration * 60;
        s.lastTick = null;
        env.vibrate(500);
        env.cancelTimers();
      } else {
        env.timer(1000);
      }
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'POMODORO');

    // Session counter
    ctx.setFont(FONT.small);
    var sessionText = s.completed + ' / ' + s.totalSessions;
    rightText(ctx, sessionText, PAD, W);

    // Buttons at bottom
    var btnH = 50;
    var btnY = H - btnH - PAD;
    var btnW = Math.floor((W - PAD * 3) / 2);

    // Time display — centered between header and buttons
    var timeTop = y;
    var timeBottom = btnY - GAP - 6 - GAP;
    var timeAreaH = timeBottom - timeTop;

    var timeStr = pad2(Math.floor(s.remaining / 60)) + ':' + pad2(s.remaining % 60);

    var fontSize = Math.min(38, Math.floor(timeAreaH * 0.8));
    ctx.setFont(fontSize);
    centerText(ctx, timeStr, timeTop + Math.floor((timeAreaH - fontSize) / 2), W);

    // Progress bar
    var barY = btnY - GAP - 6;
    var totalSecs = env.params.duration * 60;
    var progress = 1 - s.remaining / totalSecs;
    var barW = W - PAD * 2;
    ctx.strokeRect(PAD, barY, barW, 6);
    if (progress > 0) ctx.fillRect(PAD, barY, Math.floor(barW * progress), 6);

    // Buttons
    ctx.setFont(FONT.body);
    var startLabel = s.running ? 'PAUSE' : 'START';
    drawButton(ctx, env, startLabel, PAD, btnY, btnW, btnH, 'start', {});
    drawButton(ctx, env, 'RESET', PAD * 2 + btnW, btnY, btnW, btnH, 'reset', {});
  },

  destroy(env) {
    env.cancelTimers();
  }
};
