export default {
  name: 'input.todos.checklist',
  params: { title: 'To Do' },

  init(env) {
    if (!env.state.items) env.state.items = [];
    if (!env.state.inputBuf) env.state.inputBuf = '';
  },

  render(ctx, env) {
    const W = env.w;
    const H = env.h; // medium = 160
    const items = env.state.items;
    const title = env.params.title;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Title bar
    ctx.setFont(22);
    ctx.fillText(title, 12, 24);
    ctx.drawLine(0, 30, W, 30);

    // Handle keyboard input
    if (env.input.key === 'Enter' && env.state.inputBuf.trim()) {
      items.push({ text: env.state.inputBuf.trim(), done: false });
      env.state.inputBuf = '';
    } else if (env.input.key === 'Backspace') {
      env.state.inputBuf = env.state.inputBuf.slice(0, -1);
    } else if (env.input.text) {
      env.state.inputBuf += env.input.text;
    }

    // Handle tap to toggle
    if (env.input.hit) {
      const idx = parseInt(env.input.hit, 10);
      if (!isNaN(idx) && idx >= 0 && idx < items.length) {
        items[idx].done = !items[idx].done;
      }
    }

    // Render items
    ctx.setFont(18);
    const lineH = 24;
    const startY = 36;
    const maxVisible = Math.floor((H - startY - 28) / lineH);

    for (let i = 0; i < Math.min(items.length, maxVisible); i++) {
      const item = items[i];
      const y = startY + i * lineH;

      // Checkbox hitzone
      env.hitZone(12, y, W - 24, lineH, String(i));

      // Checkbox
      ctx.strokeRect(14, y + 3, 16, 16);
      if (item.done) {
        ctx.drawLine(14, y + 3, 30, y + 19);
        ctx.drawLine(30, y + 3, 14, y + 19);
      }

      // Text
      if (item.done) {
        ctx.setAlpha(0.4);
      }
      ctx.fillText(item.text, 38, y + 17);
      ctx.setAlpha(1);
    }

    // Input area at bottom
    const inputY = H - 24;
    ctx.drawLine(0, inputY - 4, W, inputY - 4);
    ctx.setFont(16);
    const cursor = env.state.inputBuf + '|';
    ctx.fillText(cursor, 12, inputY + 12);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
