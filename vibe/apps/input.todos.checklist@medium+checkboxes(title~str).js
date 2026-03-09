export default {
  name: 'input.todos.checklist',
  params: { title: 'To Do' },

  init(env) {
    if (!env.state.items) env.state.items = [];
    if (!env.state.inputBuf) env.state.inputBuf = '';
  },

  render(ctx, env) {
    const W = env.w;
    const H = env.h;
    const items = env.state.items;
    const title = (env.params && env.params.title) || 'To Do';

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Title bar
    ctx.setFont(20);
    ctx.fillText(title, 12, 6);
    ctx.setAlpha(0.2);
    ctx.drawLine(0, 28, W, 28);
    ctx.setAlpha(1);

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
    ctx.setFont(16);
    const lineH = 22;
    const startY = 32;
    const maxVisible = Math.floor((H - startY - 26) / lineH);

    for (var i = 0; i < Math.min(items.length, maxVisible); i++) {
      const item = items[i];
      const y = startY + i * lineH;

      env.hitZone(12, y, W - 24, lineH, String(i));
      ctx.strokeRect(14, y + 2, 14, 14);
      if (item.done) {
        ctx.drawLine(14, y + 2, 28, y + 16);
        ctx.drawLine(28, y + 2, 14, y + 16);
      }

      if (item.done) ctx.setAlpha(0.4);
      ctx.fillText(item.text, 36, y + 2);
      ctx.setAlpha(1);
    }

    // Input area at bottom
    const inputY = H - 22;
    ctx.setAlpha(0.2);
    ctx.drawLine(0, inputY - 4, W, inputY - 4);
    ctx.setAlpha(1);
    ctx.setFont(14);
    ctx.fillText(env.state.inputBuf + '|', 12, inputY);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
