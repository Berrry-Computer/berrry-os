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
    var W = env.w;
    var H = env.h;
    var s = env.state;
    var children = s.children;
    var topPad = 32;
    var bottomBar = 46;

    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'up') s.scrollY += 120;
      if (env.input.swipe.dir === 'down') s.scrollY = Math.max(0, s.scrollY - 120);
    }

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

    var sizeMap = { small: 80, medium: 160, large: 320, full: 800 };
    var yPos = topPad - s.scrollY;

    ctx.clip(0, topPad, W, H - topPad - bottomBar);

    for (var i = 0; i < children.length; i++) {
      var spec = children[i];
      var sizeMatch = spec.match(/@(\w+)/);
      var sizeName = sizeMatch ? sizeMatch[1] : 'small';
      var childH = sizeMap[sizeName] || 80;

      if (yPos + childH > topPad && yPos < H - bottomBar) {
        env.render(spec, { x: 0, y: yPos, w: W, h: childH });
      }

      yPos += childH;
    }

    ctx.unclip();

    // Bottom input bar
    var barY = H - bottomBar;
    ctx.setColor('#000000');
    ctx.setAlpha(0.15);
    ctx.drawLine(0, barY, W, barY);
    ctx.setAlpha(1);

    ctx.strokeRect(10, barY + 8, 28, 28);
    ctx.setFont(20);
    ctx.fillText('+', 17, barY + 10);
    env.hitZone(10, barY + 8, 28, 28, 'add');

    ctx.setFont(16);
    var inputDisplay = s.inputBuf || 'type widget spec...';
    if (!s.inputBuf) ctx.setAlpha(0.35);
    ctx.fillText(inputDisplay, 48, barY + 14);
    ctx.setAlpha(1);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
