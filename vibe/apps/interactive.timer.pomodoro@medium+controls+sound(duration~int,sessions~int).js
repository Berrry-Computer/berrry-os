export default {
  name: 'interactive.timer.pomodoro',
  params: { duration: 25, sessions: 4 },

  init(env) {
    if (env.state.remaining == null) env.state.remaining = env.params.duration * 60;
    if (env.state.running == null) env.state.running = false;
    if (env.state.completed == null) env.state.completed = 0;
    if (env.state.totalSessions == null) env.state.totalSessions = env.params.sessions;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // Spacing system — matches launcher
    var PAD = 20;
    var GAP = 8;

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
    ctx.setAlpha(1);

    // Section header
    ctx.setFont(20);
    var pomM = ctx.measureText('POMODORO');
    ctx.fillText('POMODORO', PAD, GAP);
    var sessionText = s.completed + ' / ' + s.totalSessions;
    ctx.setFont(16);
    var stm = ctx.measureText(sessionText);
    ctx.fillText(sessionText, W - stm.w - PAD, GAP + 2);

    var headerH = pomM.h + GAP;
    ctx.fillRect(PAD, headerH, W - PAD * 2, 1);

    // Buttons at bottom
    var btnH = 50;
    var btnY = H - btnH - PAD;
    var btnW = Math.floor((W - PAD * 3) / 2);

    // Time display — centered between header and buttons
    var timeTop = headerH + 1 + GAP;
    var timeBottom = btnY - GAP - 6 - GAP; // leave room for progress bar
    var timeAreaH = timeBottom - timeTop;

    var mins = Math.floor(s.remaining / 60);
    var secs = s.remaining % 60;
    var timeStr = (mins < 10 ? '0' : '') + mins + ':' + (secs < 10 ? '0' : '') + secs;

    var fontSize = Math.min(38, Math.floor(timeAreaH * 0.8));
    ctx.setFont(fontSize);
    var tm = ctx.measureText(timeStr);
    ctx.fillText(timeStr, Math.floor((W - tm.w) / 2), timeTop + Math.floor((timeAreaH - fontSize) / 2));

    // Progress bar
    var barY = btnY - GAP - 6;
    var totalSecs = env.params.duration * 60;
    var progress = 1 - s.remaining / totalSecs;
    var barW = W - PAD * 2;
    ctx.strokeRect(PAD, barY, barW, 6);
    if (progress > 0) ctx.fillRect(PAD, barY, Math.floor(barW * progress), 6);

    // Buttons
    ctx.setFont(18);
    var hit = env.input.pressed || env.input.hit;

    var startLabel = s.running ? 'PAUSE' : 'START';
    var startPressed = hit === 'start';
    if (startPressed) {
      ctx.fillRect(PAD, btnY, btnW, btnH);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.strokeRect(PAD, btnY, btnW, btnH);
    }
    var slm = ctx.measureText(startLabel);
    ctx.fillText(startLabel, PAD + Math.floor((btnW - slm.w) / 2), btnY + Math.floor((btnH - slm.h) / 2));
    if (startPressed) ctx.setColor('#000000');
    env.hitZone(PAD, btnY, btnW, btnH, 'start');

    var resetX = PAD * 2 + btnW;
    var resetPressed = hit === 'reset';
    if (resetPressed) {
      ctx.fillRect(resetX, btnY, btnW, btnH);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.strokeRect(resetX, btnY, btnW, btnH);
    }
    var rlm = ctx.measureText('RESET');
    ctx.fillText('RESET', resetX + Math.floor((btnW - rlm.w) / 2), btnY + Math.floor((btnH - rlm.h) / 2));
    if (resetPressed) ctx.setColor('#000000');
    env.hitZone(resetX, btnY, btnW, btnH, 'reset');
  },

  destroy(env) {
    env.cancelTimers();
  }
};
