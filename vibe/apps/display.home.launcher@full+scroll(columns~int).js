export default {
  name: 'display.home.launcher',
  params: { columns: 1 },

  init(env) {
    if (!env.state.scrollY) env.state.scrollY = 0;
    if (!env.state.inputBuf) env.state.inputBuf = '';
    if (!env.state.children) {
      env.state.children = [
        'display.clock@small(format~str)',
        'display.battery@small()',
        'display.date@small(format~str)',
        'input.todos.checklist@medium+checkboxes(title~str)',
      ];
    }
  },

  render(ctx, env) {
    const W = env.w;  // 600
    const H = env.h;  // full = 800
    const s = env.state;
    const children = s.children;

    // Handle swipe scrolling
    if (env.input.swipe) {
      if (env.input.swipe.dir === 'up') s.scrollY += 120;
      if (env.input.swipe.dir === 'down') s.scrollY = Math.max(0, s.scrollY - 120);
    }

    // Handle input for adding widgets
    if (env.input.key === 'Enter' && s.inputBuf.trim()) {
      env.navigate(s.inputBuf.trim());
      s.inputBuf = '';
    } else if (env.input.key === 'Backspace') {
      s.inputBuf = s.inputBuf.slice(0, -1);
    } else if (env.input.text) {
      s.inputBuf += env.input.text;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Render child widgets in a vertical stack
    ctx.clip(0, 0, W, H - 50);

    const sizeMap = { small: 80, medium: 160, large: 320, full: 800 };
    let yOffset = -s.scrollY;

    for (let i = 0; i < children.length; i++) {
      const spec = children[i];

      // Parse size from spec
      const sizeMatch = spec.match(/@(\w+)/);
      const sizeName = sizeMatch ? sizeMatch[1] : 'small';
      const childH = sizeMap[sizeName] || 80;

      // Only render if visible
      if (yOffset + childH > 0 && yOffset < H - 50) {
        // Draw separator
        if (i > 0) {
          ctx.setAlpha(0.15);
          ctx.drawLine(16, yOffset, W - 16, yOffset);
          ctx.setAlpha(1);
        }

        // Render child widget
        env.render(spec, { x: env.x, y: env.y + yOffset, w: W, h: childH });
      }

      yOffset += childH + 4; // 4px gap between widgets
    }

    ctx.unclip();

    // Clamp scroll
    const totalH = children.reduce((sum, spec) => {
      const m = spec.match(/@(\w+)/);
      return sum + (sizeMap[m ? m[1] : 'small'] || 80) + 4;
    }, 0);
    s.scrollY = Math.max(0, Math.min(s.scrollY, Math.max(0, totalH - (H - 50))));

    // Bottom input bar
    const barY = H - 46;
    ctx.drawLine(0, barY, W, barY);
    ctx.setFont(18);

    // [+] icon
    ctx.strokeRect(10, barY + 6, 32, 32);
    ctx.setFont(24);
    ctx.fillText('+', 18, barY + 32);
    env.hitZone(10, barY + 6, 32, 32, 'add');

    // Input text
    ctx.setFont(16);
    const inputDisplay = s.inputBuf || 'type widget spec...';
    if (!s.inputBuf) ctx.setAlpha(0.35);
    ctx.fillText(inputDisplay, 52, barY + 28);
    ctx.setAlpha(1);

    // Scroll indicators
    if (s.scrollY > 0) {
      ctx.setFont(16);
      ctx.setAlpha(0.4);
      ctx.fillText('\u25B2', Math.floor(W / 2) - 6, 14);
      ctx.setAlpha(1);
    }
    if (totalH > H - 50 && s.scrollY < totalH - (H - 50)) {
      ctx.setFont(16);
      ctx.setAlpha(0.4);
      ctx.fillText('\u25BC', Math.floor(W / 2) - 6, barY - 6);
      ctx.setAlpha(1);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
