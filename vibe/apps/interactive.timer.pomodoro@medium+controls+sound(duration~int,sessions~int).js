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

    if (handleBack(env)) return;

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

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 4;
    var r = Math.floor(Math.min(w, h) * 0.30);
    // Tomato body (double circle)
    ctx.drawCircle(cx, cy, r);
    ctx.drawCircle(cx, cy, r - 1);
    // Slight indent at top (two small arcs meeting at center)
    ctx.setColor('#FFFFFF');
    ctx.fillRect(cx - 4, cy - r - 1, 8, 3);
    ctx.setColor('#000000');
    ctx.drawLine(cx - 4, cy - r + 1, cx, cy - r - 1);
    ctx.drawLine(cx + 4, cy - r + 1, cx, cy - r - 1);
    // Stem
    ctx.fillRect(cx - 1, cy - r - 7, 3, 7);
    // Leaf (right)
    ctx.drawLine(cx + 1, cy - r - 5, cx + 10, cy - r - 10);
    ctx.drawLine(cx + 10, cy - r - 10, cx + 10, cy - r - 5);
    ctx.drawLine(cx + 10, cy - r - 5, cx + 3, cy - r - 3);
    // Leaf (left)
    ctx.drawLine(cx - 1, cy - r - 5, cx - 8, cy - r - 10);
    ctx.drawLine(cx - 8, cy - r - 10, cx - 8, cy - r - 5);
    ctx.drawLine(cx - 8, cy - r - 5, cx - 2, cy - r - 3);
    // Highlight curve inside
    ctx.drawLine(cx - Math.floor(r * 0.3), cy - Math.floor(r * 0.5), cx - Math.floor(r * 0.5), cy - Math.floor(r * 0.15));
  },

  destroy(env) {
    env.cancelTimers();
  }
};
