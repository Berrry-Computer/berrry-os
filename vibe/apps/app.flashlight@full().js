export default {
  name: 'app.flashlight',
  params: {},

  init(env) {
    initState(env, { on: false });
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    const w = env.w;
    const h = env.h;

    // Whole screen is a tap target
    env.hitZone(0, 0, w, h, 'toggle');

    if (env.input.hit === 'toggle' || env.input.key === ' ') {
      env.state.on = !env.state.on;
    }

    if (env.state.on) {
      // ON: all white screen with small hint text
      ctx.clear('#FFFFFF');
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'TAP TO TURN OFF', h / 2, w);
    } else {
      // OFF: normal layout with power icon
      ctx.clear('#FFFFFF');
      drawHeader(ctx, env, 'Flashlight');

      const cx = w / 2;
      const cy = h / 2 - 40;

      // Draw torch body (rectangle)
      ctx.setColor('#000000');
      ctx.fillRect(cx - 30, cy - 60, 60, 120);

      // Draw beam cone above
      // Triangle: three lines from top of body spreading upward
      ctx.drawLine(cx - 30, cy - 60, cx - 60, cy - 140);
      ctx.drawLine(cx + 30, cy - 60, cx + 60, cy - 140);
      ctx.drawLine(cx - 60, cy - 140, cx + 60, cy - 140);
      // Fill beam with horizontal lines
      for (let y = cy - 139; y < cy - 60; y += 3) {
        const t = (cy - 60 - y) / (cy - 60 - (cy - 140));
        const halfW = 30 + t * 30;
        ctx.drawLine(cx - halfW, y, cx + halfW, y);
      }

      // Draw base (small rect)
      ctx.fillRect(cx - 20, cy + 60, 40, 15);

      // Power circle at center of body
      ctx.setColor('#FFFFFF');
      ctx.fillCircle(cx, cy, 18);
      ctx.setColor('#000000');
      ctx.drawCircle(cx, cy, 18);
      // Power symbol: vertical line + arc (simplified)
      ctx.drawLine(cx, cy - 16, cx, cy - 4);
      ctx.drawCircle(cx, cy, 12);

      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'TAP TO TURN ON', cy + 120, w);
    }
  },

  icon(ctx, env) {
    const w = env.w;
    const h = env.h;
    const cx = w / 2;
    const cy = h / 2;

    // Torch body
    ctx.setColor('#000000');
    ctx.fillRect(cx - 6, cy - 8, 12, 20);

    // Beam cone
    ctx.drawLine(cx - 6, cy - 8, cx - 12, cy - 18);
    ctx.drawLine(cx + 6, cy - 8, cx + 12, cy - 18);
    ctx.drawLine(cx - 12, cy - 18, cx + 12, cy - 18);

    // Base
    ctx.fillRect(cx - 4, cy + 12, 8, 3);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

