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
    const H = env.h; // medium = 160
    const s = env.state;

    // Handle hit zones
    if (env.input.hit === 'start') {
      s.running = !s.running;
      if (s.running) {
        env.timer(1000);
      } else {
        env.cancelTimers();
      }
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

    // Title
    ctx.setFont(18);
    ctx.fillText('Pomodoro', 12, 22);

    // Sessions indicator
    const sessionText = `${s.completed}/${s.totalSessions}`;
    const stm = ctx.measureText(sessionText);
    ctx.fillText(sessionText, W - stm.w - 12, 22);

    // Time display
    const mins = Math.floor(s.remaining / 60);
    const secs = s.remaining % 60;
    const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    ctx.setFont(52);
    const tm = ctx.measureText(timeStr);
    ctx.fillText(timeStr, Math.floor((W - tm.w) / 2), 90);

    // Progress bar
    const totalSecs = env.params.duration * 60;
    const progress = 1 - s.remaining / totalSecs;
    const barY = 105;
    const barW = W - 40;
    ctx.strokeRect(20, barY, barW, 8);
    ctx.fillRect(20, barY, Math.floor(barW * progress), 8);

    // Buttons
    ctx.setFont(20);
    const btnY = 125;
    const btnH = 30;

    // Start/Pause button
    const startLabel = s.running ? 'Pause' : 'Start';
    const startW = Math.floor(W / 2) - 25;
    ctx.strokeRect(15, btnY, startW, btnH);
    const slm = ctx.measureText(startLabel);
    ctx.fillText(startLabel, 15 + Math.floor((startW - slm.w) / 2), btnY + 22);
    env.hitZone(15, btnY, startW, btnH, 'start');

    // Reset button
    const resetX = Math.floor(W / 2) + 10;
    const resetW = startW;
    ctx.strokeRect(resetX, btnY, resetW, btnH);
    const rlm = ctx.measureText('Reset');
    ctx.fillText('Reset', resetX + Math.floor((resetW - rlm.w) / 2), btnY + 22);
    env.hitZone(resetX, btnY, resetW, btnH, 'reset');
  },

  destroy(env) {
    env.cancelTimers();
  }
};
