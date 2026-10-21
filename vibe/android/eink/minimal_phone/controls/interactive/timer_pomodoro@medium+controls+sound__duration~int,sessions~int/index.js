// Declared defaults are not applied by the runtime when the widget is opened
// without params, so read them through here (else the countdown is NaN:NaN).
function param(env, key, dflt) {
  var v = env.params && Number(env.params[key]);
  return v > 0 ? v : dflt;
}
function durationMin(env) { return param(env, 'duration', 25); }
function sessionCount(env) { return param(env, 'sessions', 4); }

module.exports = {
  name: 'interactive.timer.pomodoro',
  params: { duration: 25, sessions: 4 },

  init(env) {
    initState(env, {
      remaining: durationMin(env) * 60,
      running: false,
      completed: 0,
      totalSessions: sessionCount(env),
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
      s.remaining = durationMin(env) * 60;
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
        s.remaining = durationMin(env) * 60;
        s.lastTick = null;
        env.vibrate(500);
        env.cancelTimers();
      } else {
        env.timer(1000);
      }
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Pomodoro');

    // Session counter: a plain caption on the right margin under the rule.
    ctx.setFont(FONT.small);
    var sessionText = 'Session ' + s.completed + ' of ' + (s.totalSessions != null ? s.totalSessions : '-');
    rightText(ctx, sessionText, y, W - PAD);
    y += FONT.small + GAP;

    // Buttons at bottom
    var btnH = 50;
    var btnY = H - btnH - PAD;
    var btnW = Math.floor((W - PAD * 3) / 2);

    // Time display — centered between header and buttons
    var timeTop = y;
    var timeBottom = btnY - GAP - 6 - GAP;
    var timeAreaH = timeBottom - timeTop;

    var timeStr = pad2(Math.floor(s.remaining / 60)) + ':' + pad2(s.remaining % 60);

    var fontSize = Math.min(FONT.jumbo, Math.floor(timeAreaH * 0.8));
    ctx.setFont(fontSize, 'bold');
    centerText(ctx, timeStr, timeTop + Math.floor((timeAreaH - fontSize) / 2), W);

    // Progress bar
    var barY = btnY - GAP - 6;
    var totalSecs = durationMin(env) * 60;
    var progress = 1 - s.remaining / totalSecs;
    var barW = W - PAD * 2;
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(PAD, barY, barW, 6);
    ctx.setLineWidth(1);
    if (progress > 0) ctx.fillRect(PAD, barY, Math.floor(barW * progress), 6);

    // Buttons
    ctx.setFont(FONT.body);
    var startLabel = s.running ? 'Pause' : 'Start';
    drawButton(ctx, env, startLabel, PAD, btnY, btnW, btnH, 'start', { filled: true, size: FONT.body });
    drawButton(ctx, env, 'Reset', PAD * 2 + btnW, btnY, btnW, btnH, 'reset', { size: FONT.body });
  },

  destroy(env) {
    env.cancelTimers();
  }
};
