export default {
  name: 'interactive.timer.pomodoro',
  params: { duration: 25, sessions: 4 },

  init(env) {
    initState(env, {
      remaining: env.params.duration * 60,
      running: false,
      completed: 0,
      totalSessions: env.params.sessions
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // Handle hit zones
    if (env.input.hit === 'start') {
      s.running = !s.running;
      if (s.running) env.timer(1000);
      else env.cancelTimers();
    } else if (env.input.hit === 'reset') {
      s.running = false;
      s.remaining = env.params.duration * 60;
      env.cancelTimers();
    }

    // Tick down
    if (s.running && s.remaining > 0) {
      s.remaining--;
      if (s.remaining <= 0) {
        s.completed++;
        s.running = false;
        s.remaining = env.params.duration * 60;
        env.cancelTimers();
      }
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Section header
    ctx.setFont(FONT.section);
    var pomM = ctx.measureText('POMODORO');
    ctx.fillText('POMODORO', PAD, GAP);
    var sessionText = s.completed + ' / ' + s.totalSessions;
    ctx.setFont(FONT.small);
    rightText(ctx, sessionText, GAP + 2, W);

    var headerH = pomM.h + GAP;
    ctx.fillRect(PAD, headerH, W - PAD * 2, 1);

    // Buttons at bottom
    var btnH = 50;
    var btnY = H - btnH - PAD;
    var btnW = Math.floor((W - PAD * 3) / 2);

    // Time display — centered between header and buttons
    var timeTop = headerH + 1 + GAP;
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
