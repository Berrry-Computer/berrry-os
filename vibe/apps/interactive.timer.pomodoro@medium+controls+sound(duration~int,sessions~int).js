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
    const W = env.w;
    const H = env.h;
    const s = env.state;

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

    // Use H-relative layout so it adapts to container size
    // Top row: title + sessions (height ~20)
    ctx.setFont(14);
    ctx.fillText('Pomodoro', 12, 4);
    var sessionText = s.completed + '/' + s.totalSessions;
    var stm = ctx.measureText(sessionText);
    ctx.fillText(sessionText, W - stm.w - 12, 4);

    // Time display — centered in available space above buttons
    var btnH = Math.max(44, Math.floor(H * 0.35));
    var btnY = H - btnH - 10;
    var timeAreaTop = 22;
    var timeAreaH = btnY - timeAreaTop - 12;

    var mins = Math.floor(s.remaining / 60);
    var secs = s.remaining % 60;
    var timeStr = (mins < 10 ? '0' : '') + mins + ':' + (secs < 10 ? '0' : '') + secs;

    // Pick font size to fit time area
    var fontSize = Math.min(42, Math.floor(timeAreaH * 0.75));
    ctx.setFont(fontSize);
    var tm = ctx.measureText(timeStr);
    ctx.fillText(timeStr, Math.floor((W - tm.w) / 2), timeAreaTop + Math.floor((timeAreaH - fontSize) / 2));

    // Progress bar — thin line between time and buttons
    var barY = btnY - 8;
    var totalSecs = env.params.duration * 60;
    var progress = 1 - s.remaining / totalSecs;
    var barW = W - 24;
    ctx.strokeRect(12, barY, barW, 4);
    if (progress > 0) ctx.fillRect(12, barY, Math.floor(barW * progress), 4);

    // Buttons — large touch targets at bottom
    ctx.setFont(18);
    var gap = 12;
    var btnW = Math.floor((W - gap * 3) / 2);

    // Start/Pause
    var startLabel = s.running ? 'Pause' : 'Start';
    ctx.strokeRect(gap, btnY, btnW, btnH);
    var slm = ctx.measureText(startLabel);
    ctx.fillText(startLabel, gap + Math.floor((btnW - slm.w) / 2), btnY + Math.floor((btnH - 18) / 2));
    env.hitZone(gap, btnY, btnW, btnH, 'start');

    // Reset
    var resetX = gap * 2 + btnW;
    ctx.strokeRect(resetX, btnY, btnW, btnH);
    var rlm = ctx.measureText('Reset');
    ctx.fillText('Reset', resetX + Math.floor((btnW - rlm.w) / 2), btnY + Math.floor((btnH - 18) / 2));
    env.hitZone(resetX, btnY, btnW, btnH, 'reset');
  },

  destroy(env) {
    env.cancelTimers();
  }
};
